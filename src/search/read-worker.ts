import { openSqliteFile, sqliteExec, all } from "../core/db.ts";
import { openPostgresDb } from "../core/sql-driver/open.ts";
import type { DatabaseTarget } from "../core/database.ts";
import { dirname, join } from "node:path";
import type { App } from "../core/app.ts";
import type { ReadJob } from "./read-process.ts";
import type { VectorChange } from "./vectors.ts";
import { SQLiteTextIndex } from "./sqlite-text-index.ts";
import { PostgresTextSwitch } from "./postgres-text-switch.ts";
import type { TextIndexBackend } from "./text-index.ts";

// The service's database: the SQLite file read-only, or its own PostgreSQL connection (DatabaseTarget JSON).
const postgres = process.argv[2].startsWith("{") ? JSON.parse(process.argv[2]) as DatabaseTarget : undefined;
const home = postgres ? postgres.home : dirname(process.argv[2]);
const db = postgres ? openPostgresDb(postgres.home, postgres) : openSqliteFile(process.argv[2], { readOnly: true });
// Not a read-only PostgreSQL session: the text query takes the index coordinator's share lock (FOR SHARE).
// Jobs come only from the service process; none writes.
let text: TextIndexBackend | undefined;
const textIndex = () => text ??= postgres ? new PostgresTextSwitch({ home } as App, db) : new SQLiteTextIndex(db);
// SQL reads do not load the vector engine. Its matrices are initialized only for vector jobs.
let vectors: typeof import("./vectors.ts") | undefined;
async function vectorEngine() {
  if (!vectors) {
    vectors = await import("./vectors.ts");
    vectors.setVectorIndex(new vectors.MemoryIndex({ snapshotDir: join(home, "cache", "vectors") }));
  }
  return vectors;
}
// The vector lane holds the loaded matrices: it waits longer before giving their memory back.
const idleMs = Number(process.argv[3]) || 300_000;
process.removeAllListeners("warning");
if (!postgres) sqliteExec(db, "pragma query_only = on; pragma busy_timeout = 1000;");
let modelKey = "";
let idle: ReturnType<typeof setTimeout>;
let queue = Promise.resolve();
const armIdle = () => { clearTimeout(idle); idle = setTimeout(() => process.exit(0), idleMs); idle.unref(); };
process.on("disconnect", () => process.exit(0));
process.on("message", (message: { id: number; job: ReadJob; op?: string; change?: VectorChange }) => {
  if (message.op === "invalidate") {
    // Chunk changes reach the matrices through vector_log; only a clear (model change) is sent.
    if (message.change?.op === "clear") vectors?.vectorIndex().clear();
    return;
  }
  clearTimeout(idle);
  queue = queue.then(async () => {
    const { id, job } = message;
    const phases: Record<string, { ms: number; status: "ok" }> = {};
    const measure = async <T>(name: string, fn: () => Promise<T>) => {
      const start = performance.now(); const result = await fn();
      phases[name] = { ms: Math.round(performance.now() - start), status: "ok" };
      return result;
    };
    try {
      let result: unknown;
      if (job.op === "sql") result = await measure(`${job.stage ?? "read"}.sql`, async () => all(db, job.sql, ...job.params));
      else if (job.op === "scan-lines") {
        const { scanLines } = await import("./scan-lines.ts");
        result = await measure(`${job.stage ?? "scan"}.sql`, async () => scanLines(all(db, job.sql, ...job.params) as Parameters<typeof scanLines>[0], job));
      }
      else if (job.op === "text-query") result = await measure(`${job.stage}.sql`, async () => textIndex().query(job.kind, job.args));
      else if (job.op === "ask-vectors" || job.op === "memory-vectors") {
        const { scanAskVectors, scanMemoryVectors } = await import("./ask-vectors.ts");
        result = job.op === "ask-vectors" ? scanAskVectors(db, job.vector, job.options) : scanMemoryVectors(db, job.vector, job.sql, job.params, job.threshold, job.limit);
      }
      else if (job.op === "browser-context") {
        const { queryBrowserContext } = await import("./browser-context-worker.ts");
        result = await queryBrowserContext(db, job);
      }
      else if (job.op === "watch-origins") {
        const { watchRunSourceSpaces } = await import("../core/message-origins.ts");
        result = watchRunSourceSpaces({ db }, job.runId, job.granted);
      } else if (job.op === "prepare") {
        const { vectorIndex } = await vectorEngine();
        result = await measure("vector.load", () => vectorIndex().prepare({ db } as App, job.spaces));
      }
      else if (job.op === "rerank") {
        const { rerankLocally, rerankLoadError } = await import("./rerank.ts");
        result = await measure("rerank.score", () => rerankLocally({ db, config: job.config } as App, job.query, job.passages, job.timeoutMs));
        // No scores because the model would not load: say why, so the settings page can show it.
        if (result === null && rerankLoadError()) throw new Error(rerankLoadError());
      } else {
        const mod = await import("./embeddings.ts");
        const key = JSON.stringify(job.config.embeddings);
        if (modelKey !== key) { if (modelKey) mod.resetEmbedder(); modelKey = key; }
        const app = { db, config: job.config } as App;
        if (job.op === "embed") result = await measure("embedding", () => mod.embedLocally(app, job.texts, job.kind));
        else {
          const q = job.vector ?? (await measure("vector.embed", () => mod.embedLocally(app, [job.query], "query")))[0];
          if (!q) result = [];
          else {
            const { vectorIndex } = await vectorEngine();
            await measure("vector.load", () => vectorIndex().prepare(app, job.spaces));
            result = await measure("vector.scan", async () => vectorIndex().search(app, q, job.spaces, job.limit));
          }
        }
      }
      process.send?.({ id, result, phases, stats: vectors?.vectorIndex().stats() ?? { spaces: 0, vectors: 0, bytes: 0 } });
    } catch (e) { process.send?.({ id: message.id, error: `检索查询失败：${(e as Error).message.slice(0, 300)}` }); }
    finally { armIdle(); }
  });
});
armIdle();

import { openSqliteFile, sqliteExec, all, exec, iterate, tx, dbAfter } from "../../core/db.ts";
import { openMysqlDb, openPostgres, selectedBackend } from "../../kernel/db/sql-driver/open.ts";
import type { PostgresDriver } from "../../kernel/db/sql-driver/index.ts";
import type { DatabaseTarget } from "../../kernel/db/database.ts";
import { dirname, join } from "node:path";
import type { App } from "../../core/app.ts";
import type { ReadJob } from "./read-process.ts";
import type { VectorChange } from "./vectors/vectors.ts";

// The service's database: the SQLite file read-only, or its own external connection (DatabaseTarget JSON).
const target = process.argv[2].startsWith("{") ? JSON.parse(process.argv[2]) as DatabaseTarget : undefined;
const home = target ? target.home : dirname(process.argv[2]);
// PostgreSQL: every transaction starts read-only, so SQL sent here cannot change data. The text query alone
// runs in its own read-write transaction: it takes the index coordinator's share lock (FOR SHARE), and the
// coordinator makes sure its state table exists.
const pg = target && selectedBackend(target) === "postgres" ? await openPostgres(target.home, target, { readOnly: true }) : undefined;
let mysqlDeadline: number | undefined;
const db = pg ? pg.db : target ? await openMysqlDb(home, target, { readOnly: true, readDeadline: () => mysqlDeadline }) : openSqliteFile(process.argv[2], { readOnly: true });
// Reuse one backend for text jobs only. Opening it on PostgreSQL must be inside readWrite.
const indexApp = { home, db } as App;
/**
 * `fn` in a transaction that may write, on this connection opened read-only: PostgreSQL refuses row locks
 * (`select … for share`) and DDL in a read-only transaction, and `set transaction` must come first in it.
 */
const readWrite = <T>(driver: PostgresDriver, fn: () => Promise<T>) => tx(db, async () => { await driver.native("set transaction read write"); return fn(); }, { mode: "deferred" });
/**
 * The service stops this process when a request runs past its deadline; PostgreSQL would go on running the
 * query. Each job sets statement_timeout to what is left of its budget (and a second more), so the server
 * stops too.
 */
const bound = async (deadline?: number) => { if (pg && deadline) await pg.driver.setStatementTimeout(Math.max(1000, Math.round(deadline - Date.now()) + 1000)); };
// SQL reads do not load the vector engine. Its matrices are initialized only for vector jobs.
let vectors: typeof import("./vectors/vectors.ts") | undefined;
async function vectorEngine() {
  if (!vectors) {
    vectors = await import("./vectors/vectors.ts");
    vectors.setVectorIndex(new vectors.MemoryIndex({ snapshotDir: join(home, "cache", "vectors"), graph: await graphOptions() }));
  }
  return vectors;
}
/**
 * Large spaces are searched through a graph when usearch loads here (search/vector-graph.ts). Each
 * generation is built by a child process at low priority; it keeps going if this process exits idle
 * and the next one picks its files up. OMEM_VECTOR_GRAPH_MIN sets the smallest such space (rows), or
 * `off`, for evaluating against exact scanning.
 */
async function graphOptions(): Promise<import("./vectors/vectors.ts").GraphOptions | undefined> {
  const env = process.env.OMEM_VECTOR_GRAPH_MIN;
  if (env === "off") return undefined;
  const { graphLib } = await import("./vectors/vector-graph.ts");
  if (!graphLib()) return undefined;
  const { fork } = await import("node:child_process");
  const { setPriority } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { buildThreads } = await import("./vectors/vector-graph-build.ts");
  const file = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./vectors/vector-graph-worker.ts" : "./vectors/vector-graph-worker.js", import.meta.url));
  const dir = join(home, "cache", "vectors");
  return {
    min: env && Number.isFinite(Number(env)) ? Number(env) : 10_000,
    build: (space, key, gen) => new Promise((resolve) => {
      const child = fork(file, [process.argv[2], space, dir, key, String(gen), String(buildThreads())], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      try { if (child.pid) setPriority(child.pid, 10); } catch { /* not allowed here */ }
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
      // fork needs the channel; nothing goes over it, and the build does not stop when this process exits.
      child.unref(); child.channel?.unref();
    }),
  };
}
/**
 * A query typed on another device (kernel/peers/peer-exec.ts `sql`): its first rows. The SQLite file is open
 * read-only. PostgreSQL: a read-only transaction besides the session's default, which such a query could change.
 */
async function peerRows(sql: string, limit: number) {
  if (pg) return tx(db, async () => { await exec(db, "set transaction read only"); return (await all(db, sql)).slice(0, limit); }, { mode: "deferred" });
  const rows: unknown[] = [];
  for await (const row of iterate(db, sql)) if (rows.push(row) >= limit) break;
  return rows;
}
// The vector lane holds the loaded matrices: it waits longer before giving their memory back.
const idleMs = Number(process.argv[3]) || 300_000;
process.removeAllListeners("warning");
if (!target) await sqliteExec(db, "pragma query_only = on; pragma busy_timeout = 1000;");
let modelKey = "";
let idle: ReturnType<typeof setTimeout>;
let queue = Promise.resolve();
// Reranking processes can be told to stay (rerank.keepLoaded).
let keep = false, running = 0;
const armIdle = () => {
  clearTimeout(idle);
  if (keep || running) return;
  idle = setTimeout(() => process.exit(0), idleMs);
  idle.unref();
};
process.on("disconnect", () => process.exit(0));
process.on("message", (message: { id: number; job: ReadJob; left?: number; op?: string; change?: VectorChange; on?: boolean }) => {
  const deadline = message.left === undefined ? undefined : Date.now() + message.left;
  if (message.op === "invalidate") {
    // Chunk changes reach the matrices through vector_log; only a clear (model change) is sent.
    if (message.change?.op === "clear") vectors?.vectorIndex().clear();
    return;
  }
  if (message.op === "keep") {
    keep = !!message.on;
    armIdle();
    return;
  }
  clearTimeout(idle);
  running++;
  queue = queue.then(async () => dbAfter(async () => {
    const { id, job } = message;
    const phases: Record<string, { ms: number; status: "ok" }> = {};
    const measure = async <T>(name: string, fn: () => Promise<T>) => {
      const start = performance.now(); const result = await fn();
      phases[name] = { ms: Math.round(performance.now() - start), status: "ok" };
      return result;
    };
    try {
      mysqlDeadline = deadline;
      await bound(deadline);
      let result: unknown;
      if (job.op === "sql") result = await measure(`${job.stage ?? "read"}.sql`, async () => all(db, job.sql, ...job.params));
      else if (job.op === "peer-sql") result = await peerRows(job.sql, job.limit);
      else if (job.op === "tool-latency") {
        const { toolLatency } = await import("../../kernel/peers/tool-latency.ts");
        result = await toolLatency({ db });
      }
      else if (job.op === "sandbox-assets") {
        const { readSandboxAssets } = await import("../../kernel/agent/sandbox/sandbox-assets.ts");
        result = await readSandboxAssets(db, home, job.scope);
      }
      else if (job.op === "scan-lines") {
        const { scanLines } = await import("./scan-lines.ts");
        result = await measure(`${job.stage ?? "scan"}.sql`, async () => scanLines(await all(db, job.sql, ...job.params) as Parameters<typeof scanLines>[0], job));
      }
      else if (job.op === "text-query") {
        const { textIndex } = await import("./text-index.ts");
        const query = async () => await (await textIndex(indexApp)).query(job.kind, job.args);
        result = await measure(`${job.stage}.sql`, async () => pg ? await readWrite(pg.driver, query) : await query());
      }
      else if (job.op === "ask-vectors" || job.op === "memory-vectors") {
        const { scanAskVectors, scanMemoryVectors } = await import("./asks/ask-vectors.ts");
        result = job.op === "ask-vectors" ? await scanAskVectors(db, job.vector, job.options) : await scanMemoryVectors(db, job);
      }
      else if (job.op === "page-vectors") {
        const { scanPageVectors } = await import("./vectors/page-vectors.ts");
        result = await measure("page-vectors", async () => scanPageVectors(db, job.vector, job.options));
      }
      else if (job.op === "search-uses") {
        const { scanUses } = await import("./uses/uses.ts");
        result = await measure("search-uses", async () => scanUses(db, job.vector, job.options));
      }
      else if (job.op === "finding-vectors") {
        const { scanFindings } = await import("./vectors/finding-vectors.ts");
        result = await measure("finding-vectors", async () => scanFindings(db, job.vector, job.options));
      }
      else if (job.op === "browser-context") {
        // The browser reuses this worker for related pages with a much shorter search deadline.
        await import("./text-index.ts");
        const { queryBrowserContext } = await import("./browser/browser-context-worker.ts");
        result = await queryBrowserContext(db, job);
      }
      else if (job.op === "watch-origins") {
        const { watchRunSourceSpaces } = await import("../../kernel/base/message-origins.ts");
        result = await watchRunSourceSpaces({ db }, job.runId, job.granted);
      } else if (job.op === "prepare") {
        const { vectorIndex } = await vectorEngine();
        result = await measure("vector.load", () => vectorIndex().prepare({ db } as App, job.spaces));
      }
      else if (job.op === "rerank-load") {
        const { loadReranker, rerankLoadError } = await import("./rerank.ts");
        if (!await loadReranker({ db, config: job.config } as App)) throw new Error(rerankLoadError() || "重排模型没有加载成功");
      }
      else if (job.op === "rerank") {
        const { rerankLocally, rerankLoadError } = await import("./rerank.ts");
        // The caller has been waiting since it asked, starting this process included.
        const left = Math.min(job.timeoutMs, (deadline ?? Infinity) - Date.now());
        result = await measure("rerank.score", () => rerankLocally({ db, config: job.config } as App, job.query, job.passages, left, job.config.rerank, job.partial));
        // No scores because the model would not load: say why, so the settings page can show it.
        if (result === null && rerankLoadError()) throw new Error(rerankLoadError());
      } else {
        const mod = await import("./vectors/embeddings.ts");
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
            // Closed subclasses (search/context-off.ts): skipped in the scan, looked up only for rows good enough for the top.
            const skip = job.excludeSources?.length ? (await import("./context-off.ts")).chunkSkip(db, job.excludeSources) : undefined;
            result = await measure("vector.scan", async () => await vectorIndex().search(app, q, job.spaces, job.limit, job.entryOriginals, skip));
          }
        }
      }
      process.send?.({ id, result, phases, stats: vectors?.vectorIndex().stats() ?? { spaces: 0, vectors: 0, bytes: 0 } });
    } catch (e) {
      // statement_timeout: the job ran out of its budget (the service may not have noticed yet).
      const timeout = (e as { sqlState?: string }).sqlState === "57014" || (e as { errno?: number }).errno === 3024;
      process.send?.({ id: message.id, error: `${message.job.op === "peer-sql" ? "查询失败" : "检索查询失败"}：${(e as Error).message.slice(0, 300)}`, timeout });
    }
    finally { running--; armIdle(); }
  }));
});
armIdle();
// The service counts a query's time from here (read-process.ts).
process.send?.({ ready: true });

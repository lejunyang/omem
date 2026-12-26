import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../core/app.ts";
import { dbBackend, one, run, dbTurn } from "../../core/db.ts";
import type { StorageReport } from "./storage-scan.ts";

const here = dirname(fileURLToPath(import.meta.url));
const KEY = "storage_report";
let running: { startedAt: string; done: Promise<void> } | null = null;
let lastError: string | null = null;

/** The latest scan (kept in kv across restarts) and whether one is running. */
export async function storageStatus(app: App) {
  const raw = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value;
  return { report: raw ? (JSON.parse(raw) as StorageReport) : null, running: running?.startedAt ?? null, error: lastError };
}

/** Start a scan in a child process (its memory and page reads stay out of the server) unless one is running. */
export function startStorageScan(app: App) {
  if (running) return running.done;
  // The scan reads the SQLite file itself (dbstat, free pages) from a child process.
  const backend = dbBackend(app.db);
  if (backend !== "sqlite") {
    lastError = backend === "mysql" ? "占用扫描只支持 SQLite，当前数据库是 MySQL，表大小请查 information_schema.tables" : "占用扫描按 SQLite 文件统计（dbstat、空闲页），当前数据库是 PostgreSQL，暂不支持；表的大小用数据库自己的工具看（pg_total_relation_size）";
    return Promise.resolve();
  }
  const js = resolve(here, "storage-scan.js");
  const file = existsSync(js) ? js : resolve(here, "storage-scan.ts");
  const done = new Promise<void>((ok) => {
    execFile(process.execPath, [file, app.home], { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => dbTurn(async () => {
      lastError = null;
      try {
        if (err) throw new Error(stderr.trim().split("\n").pop() || err.message);
        await run(app.db, "insert or replace into kv(key, value) values(?, ?)", KEY, JSON.stringify(JSON.parse(stdout) as StorageReport));
      } catch (e) {
        lastError = (e as Error).message;
      }
      running = null;
      ok();
    }));
  });
  running = { startedAt: new Date().toISOString(), done };
  return done;
}

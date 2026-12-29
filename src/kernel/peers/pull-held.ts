import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../core/app.ts";
import { requireSqlite } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { newEnvelope, RECORD, SNAPSHOT_ID } from "./secure/blocks.ts";
import type { Contents } from "./secure/produce.ts";

type Held = {
  id: string; dir: string; file: string; owner: string; state: "building" | "ready" | "failed";
  usedAt: number; savedAt?: number; error?: string; cancel?: () => void;
};
const HOLD_MS = 30 * 60_000;
const MAX_HELD = 2;
const caches = new Map<string, Map<string, Held>>();
let sweeper: NodeJS.Timeout | undefined;
const root = (app: App) => join(app.home, "tmp", "pull-held");

function drop(cache: Map<string, Held>, h: Held) {
  cache.delete(h.id);
  h.cancel?.();
  try { rmSync(h.dir, { recursive: true, force: true, maxRetries: 2 }); } catch { /* retry on the next startup */ }
}

function sweep(time: number) {
  for (const cache of caches.values())
    for (const h of cache.values()) if (time - h.usedAt > HOLD_MS) drop(cache, h);
  if (![...caches.values()].some(c => c.size) && sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

function watch() {
  if (!sweeper) {
    sweeper = setInterval(() => sweep(Date.now()), 60_000);
    sweeper.unref();
  }
}

/** An interrupted build (or a pre-encryption snapshot) is unusable. A completed file
 * survives a service restart: neither its data key nor its envelope is needed to serve it. */
export function clearHeldSnapshots(app: App) {
  const base = root(app);
  if (caches.has(base)) return;
  const cache = new Map<string, Held>();
  caches.set(base, cache);
  if (!existsSync(base)) return;
  for (const id of readdirSync(base)) {
    const dir = join(base, id), file = join(dir, "data.enc"), ready = join(dir, "complete");
    try {
      if (SNAPSHOT_ID.test(id) && lstatSync(dir).isDirectory() && lstatSync(ready).isFile() && lstatSync(file).isFile()) {
        const { owner, bytes } = JSON.parse(readFileSync(ready, "utf8"));
        const usedAt = statSync(ready).mtimeMs;
        if (typeof owner === "string" && /^[a-f0-9]{64}$/.test(owner) && bytes === statSync(file).size && Date.now() - usedAt < HOLD_MS) {
          cache.set(id, { id, dir, file, owner, state: "ready", usedAt });
          continue;
        }
      }
    } catch { /* incomplete */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  }
  if (cache.size) watch();
}

export function closeHeldSnapshots(app: App) {
  const cache = caches.get(root(app));
  if (cache) for (const h of cache.values()) if (h.state !== "ready") drop(cache, h);
  caches.delete(root(app));
  sweep(Date.now());
}

export async function holdSnapshot(app: App, owner: string, publicKey: string, contents: Contents) {
  requireSqlite(app.db, "设备间拉取");
  const { key, envelope } = await newEnvelope(publicKey).catch(() => { throw new HttpError(400, "快照接收公钥不合法"); });
  const { id } = envelope;
  try {
    clearHeldSnapshots(app);
    sweep(Date.now());
    const cache = caches.get(root(app))!;
    while (cache.size >= MAX_HELD) drop(cache, [...cache.values()].sort((a, b) => a.usedAt - b.usedAt)[0]);
    const dir = join(root(app), id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "data.enc");
    const h: Held = { id, dir, file, owner, state: "building", usedAt: Date.now() };
    cache.set(id, h);
    watch();
    const script = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./secure/producer-worker.ts" : "./secure/producer-worker.js", import.meta.url));
    const child = spawn(process.execPath, ["--no-warnings", script, app.home, file, id], { stdio: ["pipe", "ignore", "pipe"] });
    h.cancel = () => child.kill();
    let message = "";
    child.stderr.on("data", chunk => { message = (message + chunk.toString()).slice(-200); });
    child.on("error", () => { message = "无法启动导出进程"; });
    child.on("close", code => {
      h.cancel = undefined;
      if (cache.get(id) !== h) return;
      h.usedAt = Date.now();
      if (code === 0) {
        try {
          writeFileSync(join(dir, "complete"), JSON.stringify({ owner, bytes: statSync(file).size }), { flag: "wx", mode: 0o600 });
          h.state = "ready";
          return;
        } catch { message = "无法保存快照进度"; }
      }
      h.state = "failed";
      h.error = message.includes("磁盘空间不足") ? "生成加密快照的磁盘空间不足" : "生成加密快照失败，请检查源文件和磁盘空间";
      rmSync(file, { force: true });
    });
    const input = Buffer.concat([key, Buffer.from(JSON.stringify(contents))]);
    child.stdin.on("error", () => child.kill());
    child.stdin.end(input, () => { input.fill(0); });
    return { protocol: 2, ...envelope };
  } finally { key.fill(0); }
}

/** Bytes are immutable once visible. Hold back the final partial record until the
 * producer successfully finishes. An unfinished record must never be treated as EOF. */
export function heldSnapshot(app: App, owner: string, id: string) {
  const cache = caches.get(root(app));
  const h = cache?.get(id);
  const time = Date.now();
  if (cache && h && time - h.usedAt >= HOLD_MS) drop(cache, h);
  if (!h || h.owner !== owner || !cache?.has(id)) throw new HttpError(404, "没有这份快照，请重新拉取");
  const bytes = statSync(h.file, { throwIfNoEntry: false })?.size ?? 0;
  if (h.state === "ready" && !bytes) throw new HttpError(404, "快照已清理，请重新拉取");
  if (h.state === "ready" && time - (h.savedAt ?? 0) > 10_000) {
    utimesSync(join(h.dir, "complete"), new Date(time), new Date(time));
    h.savedAt = time;
  }
  h.usedAt = time;
  return { id, state: h.state, size: h.state === "ready" ? bytes : bytes - bytes % RECORD, file: h.file, error: h.error };
}

export function dropHeldSnapshot(app: App, owner: string, id: string) {
  const cache = caches.get(root(app)), h = cache?.get(id);
  if (!cache || h?.owner !== owner) return { dropped: false };
  drop(cache, h);
  sweep(Date.now());
  return { dropped: true };
}

export function byteRange(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]), end = Math.min(size - 1, m[2] ? Number(m[2]) : size - 1);
  if (start >= size || end < start) return null;
  return { start, end, partial: true };
}

export function sweepHeldSnapshotsForTests(nowMs: number) {
  sweep(nowMs);
  return [...caches.values()].reduce((n, c) => n + c.size, 0);
}

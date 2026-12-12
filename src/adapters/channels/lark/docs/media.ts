import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { keepOriginal } from "../../../../context/sources/import.ts";
import { larkCli } from "../../../../channels/lark-cli.ts";
import { withExtension } from "../../../../channels/lark-messages.ts";

// ---- media ---------------------------------------------------------------------------
const RATE_LIMITED = /rate|limit|frequen|too many|429|99991400/i;

/** lark-cli with a few waits when Feishu says the calls come too fast. */
async function patient(args: string[], timeoutMs: number, cwd: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await larkCli(args, timeoutMs, cwd);
    } catch (e) {
      if (attempt >= 3 || !RATE_LIMITED.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
}

/**
 * Media downloads running at once across all docs: each is a lark-cli process, and several docs can be
 * read at the same time (a refresh, a wiki crawl, a message's links), each with PARALLEL_DOWNLOADS workers.
 */
const DOWNLOAD_SLOTS = 4;
let downloading = 0;
const downloadQueue: (() => void)[] = [];

/**
 * What the downloads are doing, for the diagnosis (a doc that takes an hour to read shows nowhere else):
 * each one waiting or running with the doc it is for, and the docs whose media took long lately.
 */
type Flight = { token: string; doc: string; phase: "queued" | "download" | "preview"; since: number };
const flights = new Set<Flight>();
/** One doc's media as it was read: how many, how long they waited for a slot and ran, the slowest one. */
export type MediaCost = { items: number; failed: number; queuedMs: number; runMs: number; slowest: { token: string; ms: number } | null };
export const newMediaCost = (): MediaCost => ({ items: 0, failed: 0, queuedMs: 0, runMs: 0, slowest: null });
type SlowDoc = { at: string; doc: string; seconds: number; items: number; failed: number; queuedSec: number; runSec: number; slowest: { token: string; seconds: number } | null };
const slowDocs: SlowDoc[] = [];
/** A doc whose media took this long is kept for the diagnosis and said in the log. */
const SLOW_DOC_MS = 30_000;
const shortToken = (t: string) => (t.length > 10 ? `${t.slice(0, 6)}…${t.slice(-3)}` : t);

/** Note what a doc's media cost once it is read; a slow one goes to the log and the diagnosis. */
export function noteMediaCost(doc: string, elapsedMs: number, cost: MediaCost) {
  if (!cost.items || elapsedMs < SLOW_DOC_MS) return null;
  const sec = (ms: number) => Math.round(ms / 100) / 10;
  const row: SlowDoc = {
    at: new Date().toISOString(), doc, seconds: sec(elapsedMs), items: cost.items, failed: cost.failed, queuedSec: sec(cost.queuedMs), runSec: sec(cost.runMs),
    slowest: cost.slowest ? { token: shortToken(cost.slowest.token), seconds: sec(cost.slowest.ms) } : null,
  };
  slowDocs.push(row);
  if (slowDocs.length > 30) slowDocs.splice(0, slowDocs.length - 30);
  console.warn(`[omem] 飞书文档的素材读得慢：${doc} 用了 ${row.seconds} 秒，${row.items} 个素材（${row.failed} 个失败），等空位合计 ${row.queuedSec} 秒、下载合计 ${row.runSec} 秒${row.slowest ? `，最慢的 ${row.slowest.token} ${row.slowest.seconds} 秒` : ""}`);
  return row;
}

/** The media downloads now (running and waiting, oldest first) and the docs whose media took long lately. */
export function mediaDownloadState() {
  const now = Date.now();
  const list = [...flights].map((f) => ({ token: shortToken(f.token), doc: f.doc, phase: f.phase, seconds: Math.round((now - f.since) / 1000) })).sort((a, b) => b.seconds - a.seconds);
  return { slots: DOWNLOAD_SLOTS, running: list.filter((f) => f.phase !== "queued"), queued: list.filter((f) => f.phase === "queued").length, oldestQueuedSec: list.find((f) => f.phase === "queued")?.seconds ?? 0, slowDocs: slowDocs.slice(-10) };
}

export async function downloadMedia(app: App, token: string, type: "media" | "whiteboard", doc = "", cost?: MediaCost): Promise<string> {
  const flight: Flight = { token, doc, phase: "queued", since: Date.now() };
  flights.add(flight);
  if (downloading >= DOWNLOAD_SLOTS) await new Promise<void>((r) => downloadQueue.push(r));
  else downloading++;
  const started = Date.now();
  if (cost) cost.queuedMs += started - flight.since;
  flight.phase = "download";
  flight.since = started;
  try {
    return await downloadMediaNow(app, token, type, flight);
  } finally {
    flights.delete(flight);
    const ms = Date.now() - started;
    if (cost) {
      cost.runMs += ms;
      if (!cost.slowest || ms > cost.slowest.ms) cost.slowest = { token, ms };
    }
    // The slot passes straight to the next waiter, so the count never drops below what is running.
    const next = downloadQueue.shift();
    if (next) next();
    else downloading--;
  }
}

async function downloadMediaNow(app: App, token: string, type: "media" | "whiteboard", flight?: Flight): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "omem-doc-"));
  try {
    try {
      await patient(["docs", "+media-download", "--token", token, "--type", type, "--output", `./${token}`, "--as", "user"], 600_000, dir);
    } catch (e) {
      // Media the owner may view but not download (e.g. copied from a doc without download permission): the preview still works.
      if (type !== "media") throw e;
      if (flight) flight.phase = "preview";
      await patient(["docs", "+media-preview", "--token", token, "--output", `./${token}`, "--as", "user"], 600_000, dir).catch((p) => {
        throw new Error(`${(e as Error).message}；预览也失败：${(p as Error).message}`);
      });
    }
    const name = readdirSync(dir).find((n) => n.startsWith(token));
    if (!name) throw new Error("没有下载到文件");
    return keepOriginal(app, withExtension(join(dir, name)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

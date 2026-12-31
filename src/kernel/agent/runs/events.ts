import { withoutLiveEvidence } from "../../peers/live-output.ts";
import { telemetryRunEvent } from "../../modules/plugins/telemetry/telemetry-runs.ts";
import { redactRecordedJwts } from "../../../adapters/remote/recording/redact.ts";
import { noteRunEvent } from "../run/run-trouble.ts";
import { noteCommandGateEvent } from "../commands/command-gate-watch.ts";
import type { App } from "../../../core/app.ts";
import { all, inTx, one, run, dbEvent } from "../../../core/db.ts";
import { inBackground, isDbBusy } from "../../db/busy.ts";
import { json, now } from "../../../core/util.ts";
import { keepPromptTexts } from "../prompt/prompt-log.ts";
import type { TokenCounts } from "../types.ts";
import { forgetKeyWait, noteKeyWait } from "./key-wait.ts";
import { confirmedRead, noteCompaction } from "./source-receipts.ts";
import { runTokenUsage } from "./run-tokens.ts";

// ---- events -------------------------------------------------------------

const seqs = new Map<string, number>();
type TextBuffer = { type: string; text: string; tags: Record<string, unknown>; timer: NodeJS.Timeout };
/** Per run, one buffer per stream: sessions running side by side in one run (a review's checks) tag their text and keep apart. */
const textBuffers = new Map<string, Map<string, TextBuffer>>();

async function nextSeq(app: App, runId: string) {
  if (!seqs.has(runId)) {
    const stored = (await one<{ s: number | null }>(app.db, "select max(seq) s from run_events where run_id = ?", runId))?.s ?? 0;
    // Another event of the run may have asked at the same time: whoever is back first sets where it goes on from.
    if (!seqs.has(runId)) seqs.set(runId, Math.max(stored, ...(waiting.get(app) ?? []).filter(e => e.runId === runId).map(e => e.seq)));
  }
  const s = seqs.get(runId)! + 1;
  seqs.set(runId, s);
  return s;
}

type RunEventRow = { runId: string; seq: number; at: string; type: string; data: unknown };
/** Events the database was too busy to take, in order; present only while some wait. */
const waiting = new WeakMap<App, RunEventRow[]>();
const RETRY_MS = 1000;

async function storeEvent(app: App, { runId, seq, at, type, data }: RunEventRow) {
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", runId, seq, at, type, JSON.stringify(data));
  await app.emit({ type: "run-event", runId, seq, event: { type, data, at } });
}

/**
 * What a run did is recorded from timers and streams, where a thrown error would end the service: a row the
 * database cannot take now (another process is writing) waits its turn, and so do the ones after it.
 */
async function writeEvent(app: App, runId: string, type: string, data: unknown, at = now()) {
  const row = { runId, seq: await nextSeq(app, runId), at, type, data };
  const queue = waiting.get(app);
  // Inside a caller's transaction the write lock is already held.
  if (queue && !inTx(app.db)) queue.push(row);
  else try { await storeEvent(app, row); } catch (error) {
    if (!isDbBusy(error)) throw error;
    const others = waiting.get(app);
    if (others) return others.push(row), row.seq;
    waiting.set(app, [row]);
    setTimeout(() => dbEvent(() => storeWaiting(app)), RETRY_MS).unref();
  }
  return row.seq;
}

async function storeWaiting(app: App) {
  const queue = waiting.get(app) ?? [];
  while (queue.length) {
    try { await storeEvent(app, queue[0]); } catch (error) {
      if (isDbBusy(error)) { setTimeout(() => dbEvent(() => storeWaiting(app)), RETRY_MS).unref(); return; }
      console.error(`[omem] 运行 ${queue[0].runId} 的一条过程没有存下来：`, error);
    }
    queue.shift();
  }
  waiting.delete(app);
}

/** Offline recovery keeps the original turn time even when the event is appended days later. */
export async function recoverRunTokens(app: App, runId: string, counts: TokenCounts, at: string) {
  const total = await runTokenUsage(app, runId, { ...counts, source: "rollout" });
  if (total) await writeEvent(app, runId, "usage", total, at);
}

export async function flushRunText(app: App, runId: string) {
  await flushText(app, runId);
}
async function flushText(app: App, runId: string, stream?: string) {
  const bufs = textBuffers.get(runId);
  if (!bufs) return;
  for (const [key, b] of [...bufs]) {
    // Written by another flush while this one was at an earlier stream.
    if (stream !== undefined && key !== stream || bufs.get(key) !== b) continue;
    clearTimeout(b.timer);
    bufs.delete(key);
    if (b.text) await writeEvent(app, runId, b.type, { ...b.tags, text: b.text });
  }
  if (!bufs.size && textBuffers.get(runId) === bufs) textBuffers.delete(runId);
}

/** Streaming text is coalesced so a long answer is a handful of rows, not thousands. */
export async function addRunEvent(app: App, runId: string, type: string, data: unknown) {
  const original = data;
  // A turn's own tokens are kept as the run's running total (run-tokens.ts).
  if (type === "tokens") {
    const total = await runTokenUsage(app, runId, data);
    if (!total) return;
    type = "usage";
    data = total;
  }
  if (type === "status" || type.startsWith("tool")) {
    if (data && typeof data === "object" && "output" in data && typeof data.output === "string")
      data = { ...data, output: withoutLiveEvidence(data.output) };
    const raw = JSON.stringify(data);
    if (raw?.includes("eyJ")) {
      const safe = redactRecordedJwts(raw);
      if (safe !== raw) data = JSON.parse(safe);
    }
  }
  noteKeyWait(runId, type, data);
  await telemetryRunEvent(app, runId, type, data);
  if (type === "text" || type === "thought") {
    const { text, ...tags } = data as { text: string } & Record<string, unknown>;
    delete tags.type;
    const stream = JSON.stringify(tags);
    // Live listeners still get each delta immediately.
    const delta = () => app.emit({ type: "run-event", runId, seq: -1, event: { type: `${type}-delta`, data: { ...tags, text }, at: now() } });
    const held = () => { const b = textBuffers.get(runId)?.get(stream); return b?.type === type ? b : undefined; };
    if (!held()) await flushText(app, runId, stream);
    const b = held();
    if (b) {
      b.text += text;
      await delta();
      return;
    }
    let bufs = textBuffers.get(runId);
    if (!bufs) textBuffers.set(runId, (bufs = new Map()));
    bufs.set(stream, { type, text, tags, timer: setTimeout(() => inBackground("保存运行过程", () => flushText(app, runId, stream)), 1500) });
    await delta();
    return;
  }
  await flushText(app, runId);
  // A turn's texts go to the prompt log; the event keeps where they are.
  const seq = await writeEvent(app, runId, type, type === "prompt" ? keepPromptTexts(app, data) : data);
  if (type === "status") noteCompaction(app, runId, seq, data);
  if (type === "tool") try {
    const receipt = await confirmedRead(app, runId, original);
    if (receipt) await writeEvent(app, runId, "source-echo", receipt);
  } catch { /* Missing telemetry stays unknown. */ }
  try { await noteRunEvent(app, runId, type, data); } catch (e) { console.warn("[omem] 检查运行问题失败", e); }
  try { await noteCommandGateEvent(app, runId, type, data); } catch (e) { console.warn("[omem] 检查命令拦截失败", e); }
  return seq;
}

/** Read the last few events from the index when requested, still returning them in sequence order. */
export async function runEvents(app: App, runId: string, afterSeq = 0, last?: number) {
  await flushText(app, runId);
  if (last === 0) return [];
  type Row = { seq: number; at: string; type: string; data: string };
  const rows = last === undefined
    ? await all<Row>(app.db, "select seq, at, type, data from run_events where run_id = ? and seq > ? order by seq", runId, afterSeq)
    : (await all<Row>(app.db, "select seq, at, type, data from run_events where run_id = ? and seq > ? order by seq desc limit ?", runId, afterSeq, last)).reverse();
  return rows.map((e) => ({
    seq: e.seq,
    at: e.at,
    type: e.type,
    data: json(e.data, {}),
  }));
}

export function forgetRunSequence(runId: string) {
  seqs.delete(runId);
  forgetKeyWait(runId);
}

export type SourcePassage = { source: string; from: number; to: number; version?: string };

/** 同一份材料连续给出的行并成一段，保留中间跳过的空隙。 */
export function mergePassages(passages: SourcePassage[]) {
  const reads: SourcePassage[] = [];
  for (const p of passages) {
    const last = reads.at(-1);
    if (last && last.source === p.source && last.version === p.version && last.to + 1 === p.from) last.to = p.to;
    else reads.push({ ...p });
  }
  return reads;
}

/** 一批随任务发出的正文只记一次。source-read 单独保留给工具读取和修订凭据。 */
export async function recordSourceBatch(app: App, runId: string, passages: SourcePassage[]) {
  if (passages.length) await addRunEvent(app, runId, "source-batch", { reads: mergePassages(passages) });
}

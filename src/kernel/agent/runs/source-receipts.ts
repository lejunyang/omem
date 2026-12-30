import type { App } from "../../../core/app.ts";
import { calledThrough } from "../../tools/history.ts";
import { all } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";

/** A read proves neither delivery nor adoption. Only acknowledge a complete, matching backend echo. */
export type ReturnStamp = { digest: string; revision: string; chars: number };
export type Offered = { source: string; from: number; to: number; version: string; returned?: ReturnStamp };
export function returnedRange(source: { id: string; hash: string }, text: string, numbered: string): ReturnStamp | undefined {
  if (!numbered || !text.includes("\n\n" + numbered)) return;
  return { digest: sha256(text.trim()), revision: sha256(JSON.stringify([source.id, source.hash])), chars: text.length };
}

// Passed within a single ACP update. Never serialize untrimmed output or an arbitrary response hash.
const echo = Symbol("source-echo");
export function responseDigest(text: string) {
  return /^材料 [\w-]+ · /.test(text) ? { [echo]: sha256(text.trim()) } : {};
}

export async function confirmedRead(app: App, run: string, event: unknown) {
  const tool = event as { title?: string; input?: unknown; status?: string; [echo]?: string } | null;
  if (!tool?.[echo] || tool.status !== "completed") return;
  const title = tool.title ?? "";
  if (!/(^|[. :/]|__)read_source$/.test(title) && calledThrough(title, tool.input) !== "read_source") return;
  const reads = await all<{ seq: number; data: string }>(app.db,
    "select seq,data from run_events where run_id=? and type='source-read' order by seq desc limit 24", run);
  for (const r of reads) {
    const offered = json<Offered | null>(r.data, null)?.returned;
    if (offered?.digest === tool[echo]) return { read: r.seq, chars: offered.chars };
  }
}

// A compaction is a reason to reconsider the current task's evidence once. Ordinary calls do no extra SQL.
const pending = new WeakMap<App, Map<string, number>>();
export function noteCompaction(app: App, run: string, seq: number, event: unknown) {
  if (!(event as { compact?: { times: number } } | null)?.compact?.times) return;
  let state = pending.get(app);
  if (!state) pending.set(app, state = new Map());
  state.delete(run);
  state.set(run, seq);
  if (state.size > 512) state.delete(state.keys().next().value!);
}
export const hasCompaction = (app: App) => !!pending.get(app)?.size;
export function takeCompaction(app: App, run: string) {
  const state = pending.get(app), seq = state?.get(run);
  state?.delete(run);
  return seq;
}

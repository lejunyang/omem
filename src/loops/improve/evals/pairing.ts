import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import type { AgentEvent } from "../../../kernel/agent/types.ts";

export const evalPairingSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }).strict(),
  z.object({ mode: z.literal("scout"), ai: z.object({ profile: z.string().min(1).max(80), model: z.string().max(120).optional(), effort: z.string().max(20).optional() }).optional() }).strict(),
]);
export type EvalPairing = z.infer<typeof evalPairingSchema>;
export type EvalUsage = { input: number; output: number; cached: number | null; reported: number; missing: number };
export const emptyUsage = (): EvalUsage => ({ input: 0, output: 0, cached: 0, reported: 0, missing: 0 });
export function sumUsage(usages: EvalUsage[]): EvalUsage {
  return usages.reduce((a, u) => ({ input: a.input + u.input, output: a.output + u.output, cached: a.cached === null || u.cached === null ? null : a.cached + u.cached, reported: a.reported + u.reported, missing: a.missing + u.missing }), emptyUsage());
}
/** One indexed row, shared with the live usage statistics; no scan of the event history. */
export async function latestUsage(app: App, runId: string) {
  const row = await one<{ seq: number; data: string }>(app.db, `select seq,data from run_events indexed by progress_tokens where run_id=? and type='usage'
    and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer' order by seq desc limit 1`, runId);
  const data = json<{ input: number; output: number; cached?: number }>(row?.data, { input: 0, output: 0 });
  return { seq: row?.seq ?? 0, usage: { input: data.input, output: data.output, cached: data.cached ?? null, reported: row ? 1 : 0, missing: row ? 0 : 1 } satisfies EvalUsage };
}
export type EvalNote = { ref: string; why: string; quote?: string; delivered: boolean; beforeAnswer: boolean; opened: boolean; cited: boolean };
export type PairCost = { runId: string; status: "done" | "failed" | "timeout"; error?: string; ms: number; peak: number; calls: number; usage: EvalUsage; notes: EvalNote[]; revised: boolean; changed: boolean };

const refOf = (ref: string) => ref.replace(/#.*$/, "").replace(/^src:(mem:)/, "$1");

/** Ephemeral evaluation notes: never enter the live pair_notes or conversation steering. */
export class EvalPair {
  notes: EvalNote[] = [];
  queries: string[] = [];
  opened = new Set<string>();
  cited = new Set<string>();
  scoutRead = new Set<string>();
  beforeAnswer = true;
  closed = false;
  maxNotes: number;
  spaceId: string;
  constructor(maxNotes: number, spaceId = "personal") { this.maxNotes = maxNotes; this.spaceId = spaceId; }

  read(name: string, args: unknown, out: { text: string; isError: boolean }, scout: boolean) {
    if (out.isError) return;
    const a = args as Record<string, string>;
    if (!scout && name === "search") {
      this.queries.push(a.query.slice(0, 500));
      if (this.queries.length > 10) this.queries.shift();
    }
    let ref: string | undefined;
    if (name === "read_source") {
      const match = /^引用格式：[^\n]*\(((?:src|mem):[\w-]+)/m.exec(out.text);
      if (match) ref = match[1];
    }
    if (name === "read_page") {
      const match = /^页面 ([^\s·（]+)/.exec(out.text);
      if (match) ref = `page:${match[1]}`;
    }
    if (ref) {
      (scout ? this.scoutRead : this.opened).add(ref);
      if (!scout) for (const note of this.notes) if (note.ref === ref && note.delivered) note.opened = true;
    }
  }

  tool(name: string, args: unknown) {
    if (name === "pair_progress") return { text: JSON.stringify({ queries: this.queries, opened: [...this.opened], cited: [...this.cited], notes: this.notes }), isError: false };
    if (name !== "pair_note") return undefined;
    const a = args as { ref: string; why: string; quote?: string };
    const ref = refOf(a.ref);
    if (this.closed) return { text: "这一轮帮查已结束", isError: true };
    if (!this.scoutRead.has(ref)) return { text: "先用本轮只读工具打开出处，确认它在本轮可读范围内，再交提醒。", isError: true };
    if (this.opened.has(ref) || this.cited.has(ref)) return { text: "干活的已经看过。", isError: false };
    if (this.notes.some(n => n.ref === ref)) return { text: "这条出处已经交过。", isError: false };
    if (this.notes.length >= this.maxNotes) return { text: "本轮提醒已满。", isError: true };
    this.notes.push({ ref, why: a.why, ...(a.quote ? { quote: a.quote } : {}), delivered: false, beforeAnswer: false, opened: false, cited: false });
    return { text: "已记下提醒。", isError: false };
  }

  pending() {
    if (!this.closed) return "";
    return this.notes.filter(n => !n.delivered).map(n => `Pair 查到可能相关的：${n.why}（${n.ref}）。供参考，用不上就不用。${n.quote ? `\n原文摘句：${n.quote}` : ""}`).join("\n\n");
  }
  deliver() {
    const text = this.pending();
    if (text) for (const n of this.notes) if (!n.delivered) { n.delivered = true; n.beforeAnswer = this.beforeAnswer; }
    return text;
  }
  cite(answer: string) {
    const refs = new Set([...answer.matchAll(/(?:src|mem):[\w-]+/g)].map(m => m[0]));
    const pages = [...answer.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)].map(m => `page:${m[1].includes(":") ? m[1].replace(":", "/") : `${this.spaceId}/${m[1]}`}`);
    for (const ref of [...refs, ...pages]) this.cited.add(ref);
    for (const n of this.notes) n.cited ||= n.delivered && (refs.has(n.ref) || pages.includes(n.ref));
  }
}

/** Counts actual agent calls, including scouts, against the existing four-arm ceiling. */
export class EvalSlots {
  active = 0;
  private waiting: (() => void)[] = [];
  limit: number;
  constructor(limit: number) { this.limit = limit; }
  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.active >= this.limit) await new Promise<void>((resolve, reject) => {
      const ready = () => { signal.removeEventListener("abort", abort); resolve(); };
      const abort = () => { this.waiting.splice(this.waiting.indexOf(ready), 1); reject(signal.reason); };
      this.waiting.push(ready);
      signal.addEventListener("abort", abort, { once: true });
    });
    else this.active++;
    try { signal.throwIfAborted(); return await fn(); }
    finally { const next = this.waiting.shift(); if (next) next(); else this.active--; }
  }
}

export function costEvent(cost: { peak: number; calls: number }, e: AgentEvent) {
  if (e.type === "usage") cost.peak = Math.max(cost.peak, e.used);
  if (e.type === "tool" && e.status !== "completed" && e.status !== "failed") cost.calls++;
}

export function pairingSummary(costs: PairCost[]) {
  const notes = costs.flatMap(c => c.notes);
  return {
    runs: costs.length, usage: sumUsage(costs.map(c => c.usage)),
    ms: costs.reduce((n, c) => n + c.ms, 0), peak: Math.max(0, ...costs.map(c => c.peak)), calls: costs.reduce((n, c) => n + c.calls, 0),
    notes: notes.length, beforeAnswer: notes.filter(n => n.beforeAnswer).length,
    opened: notes.filter(n => n.opened).length, cited: notes.filter(n => n.cited).length, adopted: notes.filter(n => n.opened || n.cited).length,
    revised: costs.filter(c => c.revised).length, changed: costs.filter(c => c.changed).length,
    failed: costs.filter(c => c.status === "failed").length, timeout: costs.filter(c => c.status === "timeout").length,
  };
}

import type { AgentEvent } from "../agents/types.ts";

export type EvalPairing = { mode: "off" | "scout"; ai?: { profile: string; model?: string; effort?: string } };
export type EvalNote = { ref: string; why: string; quote?: string; delivered: boolean; beforeAnswer: boolean; opened: boolean; cited: boolean };
export type PairCost = { runId: string; status: "done" | "failed" | "timeout"; error?: string; ms: number; peak: number; calls: number; notes: EvalNote[]; revised: boolean; changed: boolean };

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
      const match = /引用格式：[^\n]*\(((?:src|mem):[\w-]+)/.exec(out.text.slice(0, 1600));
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
    return this.notes.filter(n => !n.delivered).map(n => `搭档查到可能相关的：${n.why}（${n.ref}）。供参考，用不上就不用。${n.quote ? `\n原文摘句：${n.quote}` : ""}`).join("\n\n");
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

/** Types and wording shared by the evaluation-set components (src/evals, docs/v2/loops/evals.md). */
import { fmtTime } from "../../../store";

export type RubricPoint = { id: number; text: string };
export type EvalCase = {
  kind: "knowledge" | "session" | "ask";
  id: string;
  status: "active" | "stale" | "retired";
  spaceId: string;
  title: string;
  question: string;
  asOf: string;
  baseRunId: string | null;
  original: { ai: { profile: string; model?: string; effort?: string } | null; said: string | null; emoji: string[]; resolvedAt?: number | null };
  /** Rounds kept for this case (the list gives the count; old single-turn cases count as 1). */
  turnCount?: number;
  reference: string;
  rubric: RubricPoint[];
  tags: string[];
  addedBy: "owner" | "assistant";
  signal: string | null;
  complete: boolean;
  missing: string[];
  materials: { tape: "recorded" | "events" | "none"; calls: { live: number; outside: number; commands: number; writes: number; lost: number }; sources: number; memories: number; pages: number; gold: { sources: { id: string; ranges?: [number, number][] }[]; memories: string[]; pages: string[] } };
  driftStreak: number;
  pinned: boolean;
  createdAt: string;
};
export type Standing = "live" | "frozen" | "gone";
export type Health = { health: "stable" | "frozen" | "drifted"; notes: string[] };
/** One round of a multi-turn case (src/loops/improve/evals/turns.ts): who asked, when, and what the original answer was. */
export type EvalTurn = { runId: string; asOf: string; asker: string; question: string; original: { answer: string; ai?: { profile: string; model?: string; effort?: string } | null; said?: string; emoji?: string[]; ms?: number } };
/** What `GET /api/evals/cases/preview` lists before collecting: the rounds of the segment around a run. */
/** `turns`: every round that may be picked; `suggested`: the ones collected by default (no long pause between them). */
export type CasePreview = { kind: "session" | "ask"; runId: string; turns: { runId: string; asOf: string; asker: string; question: string; answer: string }[]; suggested?: { from: number; to: number } };
export type CaseDetail = {
  case: EvalCase & { context?: string; original: EvalCase["original"] & { answer: string }; turns: EvalTurn[] };
  health: Health;
  sources: { id: string; title: string; kind: string; role: "cited" | "read"; lines: number; whole: boolean; standing: Standing; changedBeforeFreeze: boolean }[];
  memories: { id: string; kind: string; subject: string; content: string; role: "cited" | "read"; standing: Standing }[];
  pages: { id: string; title: string; role: "cited" | "read"; standing: Standing; changedBeforeFreeze: boolean }[];
  calls: { at: string; turn?: number; t: "tool" | "command"; name: string; args: string; size: number; preview: string; how: "write" | "live" | "replay" | "lost"; failed?: boolean }[];
};
/** How the configurations fared on multi-turn cases with a reference: share resolved (0–1) and the mean round it happened in. */
export type Resolution = { meanResolvedAt: number | null; resolutionRate: number | null; resolutionCases: number };
export type ConfigSummary = Resolution & { key: string; label: string; done: number; failed: number; skipped: number; void: number; scored: number; mean: number | null; misses: number; live: number; frozen: number; ms: number; peak: number };
export type EvalSummary = { cases: number; drifted: number; configs: ConfigSummary[]; pairs: { a: string; b: string; aWins: number; bWins: number; ties: number; disagreed: number }[]; error?: string };
export type EvalItem = { id: string; title: string; set: string; status: string; createdAt: string; finishedAt: string | null; runId: string | null; cases: number; configs: { key: string; label: string }[]; judge: { profile?: string; model?: string; sameFamily?: boolean }; summary: EvalSummary | null; progress: number };
export type PointVerdict = { id: number; verdict: "met" | "partial" | "missed"; reason: string; text: string };
/** A lookup run against today's data during a re-answer (a plugin allowed it): may include data from after the question. */
export type LiveCall = { name: string; args: string; at: string; code: number };
export type ResultView = { config: string; status: string; health: string; healthNote: string; answer: string; score: number | null; turns?: number; resolvedAt?: number | null; resolutionChecked?: boolean; points: PointVerdict[]; misses: { t: string; name: string; args: string }[]; live?: LiveCall[]; frozenUsed: string[]; runId: string | null; ms: number; peak: number; calls: number; error: string | null };
export type EvalRow = { caseId: string; title: string; question: string; reference: boolean; addedBy: string; deleted: boolean; results: Record<string, ResultView>; pairs: { a: string; b: string; verdict: string; agree: boolean; reason: string }[] };
export type EvalDetail = EvalItem & { rows: EvalRow[] };
type CompareSide = { status: string; score: number | null; misses: number; live?: number; turns?: number; resolvedAt?: number | null; resolutionChecked?: boolean };
export type CompareRow = { caseId: string; title: string; better: "a" | "b" | "tie" | null; by: "pair" | "score" | null; reason: string; a: CompareSide | null; b: CompareSide | null; points: { id: number; text: string; a: string; b: string; aReason: string; bReason: string }[] };
export type Compare = { a: { key: string; label: string } & Partial<Resolution>; b: { key: string; label: string } & Partial<Resolution>; tally: { a: number; b: number; tie: number; none: number }; rows: CompareRow[] };
export type RetrievalReport = {
  total: number; skipped: { caseId: string; title: string; message: string }[]; complete10: number; strictRecall10: number; empty: number; p95Ms: number;
  mode: string; cases: number; withoutEvidence: number; ndcg10: number; recall10: number; recall50: number; mrr10: number; avgMs: number; rows: { caseId: string; title: string; gold: number; strict10: number; firstStrictAt: number | null; later: boolean; hits: number; found10: number; found50: number; firstAt: number | null; missed: string[] }[] };

export const SIGNAL: Record<string, string> = { negative: "得到负面表情", correction: "被本人纠正过", notFound: "回答说没找到", timeout: "超时", slow: "慢", normal: "", positive: "得到正面表情", manual: "" };
export const HEALTH: Record<string, string> = { stable: "材料稳定", frozen: "用了冻结副本", drifted: "已经漂了" };
export const RESULT: Record<string, string> = { done: "完成", failed: "没跑完", skipped: "没计分", void: "作废" };
export const VERDICT: Record<string, string> = { met: "达到", partial: "部分", missed: "没达到" };
export const STANDING: Record<Standing, string> = { live: "和库里一致", frozen: "库里变了，用冻结的", gone: "没有了" };
export const HOW: Record<string, string> = { live: "重跑时现查", replay: "按当时的返回回答", lost: "没录全", write: "写入，不重放" };
export const RUN_STATUS: Record<string, string> = { queued: "排队中", running: "进行中", done: "完成", failed: "失败" };

export const pct = (x: number | null | undefined) => (x === null || x === undefined ? "—" : `${Math.round(x * 100)}%`);
export const took = (ms: number) => (ms < 1000 ? "—" : ms < 60_000 ? `${Math.round(ms / 1000)} 秒` : `${Math.round(ms / 6000) / 10} 分钟`);
/** Who added a case and why, in a few words. */
export const origin = (c: Pick<EvalCase, "addedBy" | "signal">) => (c.addedBy === "assistant" ? `助手挑的${c.signal && SIGNAL[c.signal] ? ` · ${SIGNAL[c.signal]}` : ""}` : "本人收的");

/** "第 2 轮查到" / "没查到" / "" (not judged): whether a multi-turn answer got to the reference conclusion. */
export function resolvedText(r: { resolvedAt?: number | null; resolutionChecked?: boolean } | null | undefined) {
  if (!r) return "";
  if (typeof r.resolvedAt === "number") return `第 ${r.resolvedAt} 轮查到`;
  return r.resolutionChecked ? "没查到" : "";
}
/** "查到率 67%（3 题，平均第 1.5 轮）", or "" when no multi-turn case was judged. */
export function resolutionText(r: Partial<Resolution> | null | undefined) {
  if (!r?.resolutionCases) return "";
  return `查到率 ${pct(r.resolutionRate)}（${r.resolutionCases} 题${typeof r.meanResolvedAt === "number" ? `，平均第 ${r.meanResolvedAt} 轮` : ""}）`;
}
/** One line per live lookup, for a tooltip or a list: the command, when it ran, a failing exit code. */
export function liveLine(c: LiveCall) {
  let args = c.args;
  try {
    const argv = JSON.parse(c.args) as unknown;
    if (Array.isArray(argv)) args = argv.map(String).join(" ");
  } catch {
    // Cut at 300 characters: shown as it came.
  }
  return `${`${c.name} ${args}`.trim()} · ${fmtTime(c.at)}${c.code ? ` · 退出码 ${c.code}` : ""}`;
}
export const LIVE_NOTE = "实时查询用的是重答时的数据，可能包含提问之后的数据";

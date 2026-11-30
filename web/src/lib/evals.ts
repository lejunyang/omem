/** Types and wording shared by the evaluation-set components (src/evals, docs/v2/evals.md). */
export type RubricPoint = { id: number; text: string };
export type EvalCase = {
  id: string;
  status: "active" | "stale" | "retired";
  spaceId: string;
  title: string;
  question: string;
  asOf: string;
  baseRunId: string | null;
  original: { ai: { profile: string; model?: string; effort?: string } | null; said: string | null; emoji: string[] };
  reference: string;
  rubric: RubricPoint[];
  tags: string[];
  addedBy: "owner" | "assistant";
  signal: string | null;
  complete: boolean;
  missing: string[];
  materials: { tape: "recorded" | "events" | "none"; calls: { live: number; outside: number; commands: number; writes: number; lost: number }; sources: number; memories: number; pages: number; gold: { sources: { id: string }[]; memories: string[]; pages: string[] } };
  driftStreak: number;
  pinned: boolean;
  createdAt: string;
};
export type Standing = "live" | "frozen" | "gone";
export type Health = { health: "stable" | "frozen" | "drifted"; notes: string[] };
export type CaseDetail = {
  case: EvalCase & { context?: string; original: EvalCase["original"] & { answer: string } };
  health: Health;
  sources: { id: string; title: string; kind: string; role: "cited" | "read"; lines: number; whole: boolean; standing: Standing; changedBeforeFreeze: boolean }[];
  memories: { id: string; kind: string; subject: string; content: string; role: "cited" | "read"; standing: Standing }[];
  pages: { id: string; title: string; role: "cited" | "read"; standing: Standing; changedBeforeFreeze: boolean }[];
  calls: { at: string; t: "tool" | "command"; name: string; args: string; size: number; preview: string; how: "write" | "live" | "replay" | "lost"; failed?: boolean }[];
};
export type ConfigSummary = { key: string; label: string; done: number; failed: number; skipped: number; void: number; scored: number; mean: number | null; misses: number; frozen: number; ms: number; peak: number };
export type EvalSummary = { cases: number; drifted: number; configs: ConfigSummary[]; pairs: { a: string; b: string; aWins: number; bWins: number; ties: number; disagreed: number }[]; error?: string };
export type EvalItem = { id: string; title: string; set: string; status: string; createdAt: string; finishedAt: string | null; runId: string | null; cases: number; configs: { key: string; label: string }[]; judge: { profile?: string; model?: string; sameFamily?: boolean }; summary: EvalSummary | null; progress: number };
export type PointVerdict = { id: number; verdict: "met" | "partial" | "missed"; reason: string; text: string };
export type ResultView = { config: string; status: string; health: string; healthNote: string; answer: string; score: number | null; points: PointVerdict[]; misses: { t: string; name: string; args: string }[]; frozenUsed: string[]; runId: string | null; ms: number; peak: number; calls: number; error: string | null };
export type EvalRow = { caseId: string; title: string; question: string; reference: boolean; addedBy: string; deleted: boolean; results: Record<string, ResultView>; pairs: { a: string; b: string; verdict: string; agree: boolean; reason: string }[] };
export type EvalDetail = EvalItem & { rows: EvalRow[] };
export type CompareRow = { caseId: string; title: string; better: "a" | "b" | "tie" | null; by: "pair" | "score" | null; reason: string; a: { status: string; score: number | null; misses: number } | null; b: { status: string; score: number | null; misses: number } | null; points: { id: number; text: string; a: string; b: string; aReason: string; bReason: string }[] };
export type Compare = { a: { key: string; label: string }; b: { key: string; label: string }; tally: { a: number; b: number; tie: number; none: number }; rows: CompareRow[] };
export type RetrievalReport = { mode: string; cases: number; withoutEvidence: number; ndcg10: number; recall10: number; recall50: number; mrr10: number; avgMs: number; rows: { caseId: string; title: string; gold: number; found10: number; found50: number; firstAt: number | null; missed: string[] }[] };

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

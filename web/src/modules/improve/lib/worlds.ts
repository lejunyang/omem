/** What was measured on frozen libraries (src/loops/improve/worlds/results.ts, docs/v2/loops/worlds.md 第 9 节): one shape whatever was measured. */
export type Verdict = "better" | "worse" | "same" | "unclear" | "once";
export type Line = {
  key: string; label: string; group: string; unit: "share" | "number"; better: "more" | "less";
  setups: ({ mean: number; low: number; high: number; runs: number } | null)[];
  compared: ({ diff: number; verdict: Verdict } | null)[];
};
export type ResultItem = { id: string; kind: string; title: string; world: string | null; at: string; startedAt: string; finishedAt: string | null; error: string | null; setups: string[]; main: Line[]; notes: number; replays: number };
export type Replay = { dir: string; what: string; setup: string; run: number; status: "done" | "failed" | "timeout" | "crashed" | null; error?: string; ms: number | null };
export type ResultDetail = Omit<ResultItem, "main" | "notes" | "replays"> & { kindLabel: string; lines: Line[]; notes: string[]; replays: Replay[]; report: string | null };
/** One thing a run did (src/loops/improve/worlds/timeline.ts). */
export type Step = { at: string; run: string; kind: string; role: string; type: "run" | "task" | "call" | "note"; what: string; failed?: true; sources: string[]; pages: string[]; file?: string; tokens?: { input?: number; output?: number; cached?: number | null } };

export const VERDICT: Record<Verdict, { text: string; tone: string; why: string }> = {
  better: { text: "变好", tone: "ok", why: "差距比自己几次之间的波动大" }, worse: { text: "变差", tone: "danger", why: "差距比自己几次之间的波动大" },
  same: { text: "一样", tone: "", why: "" }, unclear: { text: "没分出来", tone: "", why: "差距没有超过自己几次之间的波动" }, once: { text: "没分出来", tone: "", why: "各只跑了一次，不知道波动有多大" },
};
export const REPLAY: Record<NonNullable<Replay["status"]>, string> = { done: "跑完", failed: "失败", timeout: "超时", crashed: "中途退出" };

export function figure({ unit }: Pick<Line, "unit">, v: number) {
  if (unit === "share") return `${(v * 100).toFixed(1).replace(/\.0$/, "")}%`;
  if (Math.abs(v) >= 10_000) return `${(v / 10_000).toFixed(1).replace(/\.0$/, "")} 万`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
/** From the lowest to the highest of its runs, when they differ. */
export const spread = (l: Line, s: NonNullable<Line["setups"][number]>) => (s.runs > 1 && s.high > s.low ? `${figure(l, s.low)}～${figure(l, s.high)}` : "");
export const groupsOf = (lines: readonly Line[]) => [...new Set(lines.map((l) => l.group))].map((name) => ({ name, lines: lines.filter((l) => l.group === name) }));
/** The first group's figures on one line, in the order of the setups: what a result is known by in the list. */
export const mainLine = (r: Pick<ResultItem, "main">) => r.main.map((l) => `${l.label} ${l.setups.map((s) => (s ? figure(l, s.mean) : "没有")).join(" / ")}`).join(" · ");

/** How far into the replay a step was. */
export function since(first: string, at: string) {
  const s = Math.max(0, Math.round((Date.parse(at) - Date.parse(first)) / 1000));
  return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}
export const STEPS = { all: "全部", texts: "任务和稿子", failed: "出错的" } as const;
export type StepFilter = keyof typeof STEPS;
/** A step stays with the run it is in: a run none of whose steps is shown has no heading. */
export const shownSteps = (steps: readonly Step[], filter: StepFilter) => steps.filter((s) => filter === "all" || (filter === "failed" ? s.failed : s.type === "run" || !!s.file));

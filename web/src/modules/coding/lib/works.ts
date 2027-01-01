/**
 * Coding work as the run page's “编码” view and the requirements page show it (src/loops/coding/tasks/code-works.ts):
 * one entry per delegation or branch review with all its rounds.
 */
import type { DesignCounts, DesignOrigin, DesignStatus } from "../../designs/lib/designs";
export type WorkGroup = "owner" | "active" | "assistant" | "idle" | "ended";
export type WorkPhase = "queued" | "design" | "coding" | "checking" | "verify" | "look" | "arbitrate" | "plan" | "review" | "lead" | "peer";
export type WorkAction = "stop" | "retry" | "discard" | "confirm" | "apply" | "move" | "code-here" | "clean" | "branch";
export type WorkRepo = { space: string; branch: string | null; base: string | null; cutFrom: string | null; newBranch: boolean; pushedAt: string | null };
export type CodeWork = {
  rootId: string;
  latestId: string;
  title: string;
  spaceId: string | null;
  stage: { key: string; text: string; cls: string; group: WorkGroup };
  /** The latest round's phase while it runs (src/loops/coding/tasks/code-works.ts WorkPhase); older servers send none. */
  phase?: WorkPhase | null;
  /** A stage review under way: how many checks it runs and how many handed in. */
  review?: { checks: number; done: number } | null;
  now: string;
  next: { text: string; actions: WorkAction[] };
  branchReview: boolean;
  branchWork: boolean;
  taskMode: boolean;
  rounds: number;
  progress: { build: [number, number]; fix: [number, number]; owner: number; assistant: number; later: number } | null;
  open: number;
  item: { id: string; title: string } | null;
  /** The item it was done while working on, in another repository: background only, no flow or requirement points. */
  background?: { id: string; title: string } | null;
  reqs: { id: string; title: string; kind: string }[];
  repos: WorkRepo[];
  peer: string | null;
  createdAt: string;
  updatedAt: string;
};
export type WorkRound = { id: string; round: number; status: string; title: string; verdict: string | null; createdAt: string; finishedAt: string | null };
/** The check before coding (src/loops/coding/checks/pre-check.ts). */
export type PreCheck = {
  summary: string; at: string; by: { profile: string; model?: string } | null;
  areas?: { files: string[]; note: string }[];
  impacts?: { text: string; where?: string[]; reqs?: string[]; refs?: string[] }[];
  reuse?: { what: string; where: string; how?: string; gap?: string }[];
  history?: { text: string; where?: string[]; refs: string[] }[];
  regressions?: { text: string; how?: string; reqs?: string[]; auto: boolean }[];
  questions?: string[];
};
/** The design the work is based on (docs/v2/loops/coding/coding-plan.md §6.4). */
export type WorkDesign = { id: string; origin: DesignOrigin; status: DesignStatus; revision: number; counts: DesignCounts };
export type CodeWorkDetail = CodeWork & { task: string; roundList: WorkRound[]; points: { id: string; title: string; status: string | null; at: string | null }[]; artifacts?: number; preCheck?: PreCheck | null; design?: WorkDesign | null; tour?: { mode: "off" | "manual" | "auto"; steps: number | null } };

export const GROUPS: { id: WorkGroup; label: string }[] = [
  { id: "owner", label: "等你" },
  { id: "active", label: "进行中" },
  { id: "assistant", label: "助手在处理" },
  { id: "idle", label: "搁着" },
  { id: "ended", label: "已结束" },
];

/** Terminal colour codes in check output recorded before the host dropped them (ESC is invisible, “[32m” is not). */
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

/** “需求 2/3 · 评审修改 3/5 · 第 3 轮”: how far it got, in the owner's words. */
export function progressText(w: CodeWork) {
  const p = w.progress;
  const parts: string[] = [];
  if (w.branchReview) parts.push("分支评审");
  if (p && p.build[1]) parts.push(`需求 ${p.build[0]}/${p.build[1]}`);
  if (p && p.fix[1]) parts.push(`评审修改 ${p.fix[0]}/${p.fix[1]}`);
  if (p?.later) parts.push(`以后再做 ${p.later}`);
  if (!w.branchReview) parts.push(`${w.rounds} 轮`);
  return parts.join(" · ");
}

/** “前端 · feat/x ← main”: the repositories and the branch they work on. */
export function branchText(w: CodeWork, spaceName: (id: string) => string) {
  const names = w.repos.map((r) => spaceName(r.space));
  const branches = [...new Set(w.repos.map((r) => r.branch).filter(Boolean))];
  const from = [...new Set(w.repos.map((r) => (w.branchReview ? r.base : r.cutFrom)).filter(Boolean))];
  const pushed = w.repos.some((r) => r.pushedAt);
  return [names.join("、"), branches.length ? `${branches.join("、")}${from.length ? ` ← ${from.join("、")}` : ""}` : "", pushed ? "推送过" : ""].filter(Boolean).join(" · ");
}

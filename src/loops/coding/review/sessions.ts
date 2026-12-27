import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { loadRole } from "../../../kernel/agent/run/runner.ts";
import {
  BUILTIN_CHECKS, checkBrief, FINDING_FORMAT, namedReviewAI, REVIEW_TOOLS, reviewChecks, reviewPickAllowed, rotatedExecution, SEVERITY_LABEL,
  type CheckInfo, type ReviewPlan,
} from "./review.ts";

/**
 * Which checks of a round share one session (docs/v2/loops/coding/review.md §4.1). The built-in checks are
 * angles on the same change: one session reads the requirement and the diff once and goes through them one by
 * one, handing in each check's own conclusion (`submit_review` with `check`), so what is stored, counted and
 * re-reviewed stays per check. A profile the owner made a check keeps a session of its own (its tools, skills
 * and AI are its own), and so does a check whose AI the owner named.
 */

/** One session of a round: its checks, and its place among the shared ones (0 is the first; null: a profile's own or an explicitly named AI). */
export type ReviewSession = { names: string[]; at: number | null };

/** auto: together, apart where review-lead says so; two: always two when there are two checks; separate: one per check. */
export const SESSION_MODES = ["auto", "two", "separate"] as const;
export const MAX_SESSIONS = 3;

type NamedAIs = Parameters<typeof namedReviewAI>[0];

export function reviewSessions(app: App, plan: Pick<ReviewPlan, "checks" | "sessions">, input: NamedAIs = {}): ReviewSession[] {
  const mode = app.config.review.sessions ?? "auto";
  if (mode === "separate") return plan.checks.map((n) => ({ names: [n], at: null }));
  const order = new Map(reviewChecks(app).map((c, i) => [c.name, i]));
  const checks = [...plan.checks].sort((a, b) => (order.get(a) ?? order.size) - (order.get(b) ?? order.size));
  // A study sets one AI for the whole review. Only a per-check pick needs its own session.
  const perCheck = input.studyFindingId ? { ...input, reviewExecution: undefined } : input;
  const shared = checks.filter((n) => BUILTIN_CHECKS[n] && !namedReviewAI(perCheck, n));
  const asked = (n: string) => plan.sessions?.[n] ?? 1;
  // Two sessions whatever review-lead said: it did not divide them, so every other check goes to the second.
  const alternate = mode === "two" && new Set(shared.map(asked)).size === 1;
  const groups = new Map<number | string, string[]>();
  for (const n of checks) {
    const i = shared.indexOf(n);
    const key = i < 0 ? n : alternate ? i % 2 : asked(n);
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  let at = 0;
  return [...groups].map(([key, names]) => ({ names, at: typeof key === "number" ? at++ : null }));
}

/** A session's name in events and on the page: its checks (`reviewer+review-business`), read back by `sessionChecks`. */
export const sessionName = (names: string[]) => names.join("+");
export const sessionChecks = (name: string) => name.split("+");

/**
 * The model of `review.rotation` a session takes, or null for its own AI. The first session of the first
 * round keeps its own; the ones beside it and the later rounds walk the list, so sessions that review at the
 * same time run on different models, and on another device when the list names its backend. A task-driven
 * delegation keeps each session's model across its stages (`round` null).
 */
export async function sessionExecution(app: App, session: ReviewSession, plan: ReviewPlan, round: number | null, rotate: boolean): Promise<Execution | null> {
  if (session.at === null) return round === null ? null : await rotatedExecution(app, round, plan.checks.indexOf(session.names[0]), rotate);
  const list = await seqFilter(app.config.review.rotation ?? [], (p) => reviewPickAllowed(app, p));
  const step = (round === null ? 0 : round - 1) + session.at;
  if (!rotate || !step || !list.length) return null;
  return { ...list[(step - 1) % list.length], source: "auto", reason: session.at ? `同时评审的第 ${session.at + 1} 个会话换一个模型` : `多轮评审换模型：第 ${round} 轮` };
}

/** What the roles of a session's other checks may use that its first one's does not (the history check's `code_history`). */
export const sessionTools = (app: App, names: string[]) =>
  names.length < 2 ? [] : [...new Set(names.flatMap((n) => loadRole(n, app).tools))].filter((t) => REVIEW_TOOLS.includes(t));

/** What a session is told about its checks: one check as always; several with each one's guide and how to hand them in. */
export function sessionBrief(app: App, names: string[], infos: Map<string, CheckInfo>, plan: ReviewPlan) {
  const focus = (n: string) => (plan.focus?.[n] ? `这次请重点看：${plan.focus[n]}` : "");
  if (names.length === 1) return [checkBrief(infos.get(names[0])!, plan), plan.focus?.[names[0]] ? `## 这次请重点看\n\n${plan.focus[names[0]]}` : ""].filter(Boolean).join("\n\n");
  const label = (n: string) => infos.get(n)?.label ?? n;
  const others = plan.checks.filter((n) => !names.includes(n));
  return [
    `## 这次你负责 ${names.length} 个评审项：${names.map((n) => `${label(n)}（${n}）`).join("、")}`,
    `先把需求和改动整体读懂一遍，再一项一项过：每一项都按它自己的要求完整看一遍，不因为前面已经找到问题就略过后面的。各项要求里写的“你只看……”“另有评审项”，说的是那一项的范围。${others.length ? `另有 ${others.map(label).join("、")} 由别的会话独立评审，不用看它们的角度。` : ""}`,
    [
      "- 每一项单独调用一次 `submit_review`，用 `check` 写它的名字；看完一项就可以先交这一项。没有问题也要交：findings 传空数组，在 summary 里写清查了什么。",
      "- 同一个问题只报一次，放在最贴切的那一项下面。",
      `- 每一项里多严重的问题会要求再改一轮：${names.map((n) => `${label(n)}是${SEVERITY_LABEL[infos.get(n)?.blocks ?? "major"]}及以上`).join("，")}；低于这一级的只列出来。`,
      "- 全部交齐以后再用文字写总的结论：第一行 `结论：通过` 或 `结论：需要修改`。",
    ].join("\n"),
    // The first check's guide is the session's own role; the others' come with the task.
    [`## 评审项 ${label(names[0])}（${names[0]}）`, "要求见你的角色说明。", focus(names[0])].filter(Boolean).join("\n\n"),
    ...names.slice(1).map((n) => [`## 评审项 ${label(n)}（${n}）`, focus(n), loadRole(n, app).body].filter(Boolean).join("\n\n")),
    FINDING_FORMAT,
  ].join("\n\n");
}

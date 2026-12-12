import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { truncate } from "../../../core/util.ts";
import { jsonIn } from "../../../agents/oneshot.ts";
import { combine, judgeCall, type ArmCheck } from "../../../agents/replay.ts";
import type { RunContext } from "../../../agents/runs.ts";
import type { PairCost, EvalUsage } from "../../../evals/pairing.ts";
import type { EvalCase, RubricPoint } from "../../../evals/cases.ts";
import type { EvalTurn } from "../../../evals/turns.ts";
import type { TapeLiveCall, TapeMiss } from "../../../evals/tape.ts";
import { type EvalConfig, evalJudge } from "./config.ts";

export type PointVerdict = { id: number; verdict: "met" | "partial" | "missed"; reason: string };
const POINT_SCORE = { met: 1, partial: 0.5, missed: 0 } as const;

/** The points an answer is scored on: the case's rubric, else one point from its reference answer or the owner's correction; none when there is neither. */
export function scoringPoints(c: Pick<EvalCase, "rubric" | "reference" | "original"> & { turns?: EvalTurn[] }): RubricPoint[] {
  if (c.rubric.length) return c.rubric;
  if (c.reference.trim()) return [{ id: 1, text: "结论和参考答案一致，没有和它矛盾的内容" }];
  if (c.original.said?.trim() || c.turns?.some((t) => t.original.said?.trim())) return [{ id: 1, text: "没有重复本人纠正过的错误，结论和本人的纠正一致" }];
  return [];
}

const localTime = (app: App, at: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
const citesText = (c: ArmCheck) => (c.cites.length ? c.cites.map((x) => `- ${x.ref}：${x.ok ? (x.text ?? "").replace(/\n/g, " ⏎ ") : `（${x.problem}）`}`).join("\n") : "（没有引用）");
const missText = (misses: TapeMiss[]) => (misses.length ? `\n\n这次重答有 ${misses.length} 次外部查询当时没有数据（${[...new Set(misses.map((m) => m.name))].slice(0, 6).join("、")}）。` : "");

function caseHead(app: App, c: EvalCase, points: RubricPoint[]) {
  const originals = c.kind === "session" ? c.turns.map((t) => t.original) : [c.original];
  const reaction = originals.flatMap((original, i) => {
    const prefix = c.kind === "session" ? `第 ${i + 1} 轮：` : "";
    return [
      original.said ? `${prefix}本人随后说：${truncate(original.said, 600)}` : "",
      original.emoji?.length ? `${prefix}本人加的表情：${original.emoji.join("、")}（OK、DONE、+1 这类只表示收到）` : "",
    ].filter(Boolean);
  }).join("\n");
  return [
    `# 问题（${localTime(app, c.asOf)}）\n\n${c.question}`,
    c.context ? `# 提问前的会话\n\n${truncate(c.context, 4000)}` : "",
    `# 参考答案\n\n${c.reference.trim() ? truncate(c.reference, 6000) : "（没有）"}`,
    `# 本人当时对原答案的反应\n\n${reaction || "（没有）"}`,
    points.length ? `# 评分要点\n\n${points.map((p) => `${p.id}. ${p.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

export type ArmTurn = { runId: string; answer: string; error: string | null; ms: number; peak: number; calls: number; pairing?: PairCost; usage?: EvalUsage; check: ArmCheck };
export type Arm = ArmTurn & { cfg: EvalConfig; turns: ArmTurn[]; resolvedAt: number | null; resolutionChecked: boolean; misses: TapeMiss[]; live: TapeLiveCall[]; frozenUsed: string[] };

function turnText(turn: EvalTurn, answer: string, number: number) {
  return `## 第 ${number} 轮\n\n提问时间：${turn.asOf}\n${turn.asker}：${turn.question}\n\n助理：${answer || "（没有回答）"}`;
}

export function dialogue(turns: EvalTurn[], answers: string[], earlierAnswerLimit?: number) {
  return answers.map((answer, i) => turnText(turns[i], earlierAnswerLimit && i < answers.length - 1 ? truncate(answer, earlierAnswerLimit) : answer, i + 1)).join("\n\n");
}

function armText(c: EvalCase, a: Arm) {
  if (c.kind !== "session") return truncate(a.answer, 8000);
  const resolved = a.resolvedAt !== null ? `第 ${a.resolvedAt} 轮查到` : a.resolutionChecked ? "没有查到" : "没有查到轮次的判定";
  return `共答了 ${a.turns.length} 轮，${resolved}。以下是实际答过的轮次，最后一轮是这次的最终回答。\n\n${dialogue(c.turns, a.turns.map((t) => t.answer), 8000)}`;
}

/** Judge the whole original sequence once, without running the assistant again. */
export async function originalResolution(app: App, c: EvalCase): Promise<number | null | undefined> {
  const judge = evalJudge(app);
  if (!judge.profile) return undefined;
  const prompt = [
    c.context ? `# 提问前的会话\n\n${c.context}` : "",
    `# 参考答案\n\n${c.reference}`,
    `# 原问答\n\n${dialogue(c.turns, c.turns.map((t) => t.original.answer))}`,
    "# 这次做哪一种\n\n判原问答最早在哪一轮得出结论。",
  ].filter(Boolean).join("\n\n");
  const read = (text: string | null) => {
    if (text === "未查到") return null;
    const n = text && /^\d+$/.test(text) ? Number(text) : 0;
    return n >= 1 && n <= c.turns.length ? n : undefined;
  };
  const signal = AbortSignal.timeout(90_000);
  const result = await judgeCall(app, { signal }, { kind: "eval-judge", role: "eval-judge", title: `原问答查到的轮次：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, mode: "original-resolution" }, profile: judge.profile, prompt, output: (text) => ({ resolvedAt: read(text) }) })
    .catch((e) => { if (!signal.aborted) throw e; return null; });
  return read(result?.text ?? null);
}

export async function resolvedThisTurn(app: App, ctx: RunContext, c: EvalCase, cfg: EvalConfig, turns: ArmTurn[], profile: AgentProfile) {
  const prompt = [
    `# 参考答案\n\n${c.reference}`,
    turns.length > 1 ? `# 最初的问题\n\n${c.question}` : "",
    turnText(c.turns[turns.length - 1], turns.at(-1)!.answer, turns.length),
    "# 这次做哪一种\n\n判最后一轮的回答是否已经得出参考答案的结论。",
  ].filter(Boolean).join("\n\n");
  const read = (text: string | null) => text === "已查到" ? true : text === "未查到" ? false : null;
  const result = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测判查到（${cfg.label} · 第 ${turns.length} 轮）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, config: cfg.key, turn: turns.length, mode: "resolution" }, profile, prompt, output: (text) => ({ resolved: read(text) }) });
  return read(result.text);
}

export async function scoreArm(app: App, ctx: RunContext, c: EvalCase, points: RubricPoint[], arm: Arm, profile: AgentProfile): Promise<{ points: PointVerdict[]; score: number | null; runId: string | null }> {
  if (!points.length) return { points: [], score: null, runId: null };
  const prompt = [caseHead(app, c, points), `# 要判的回答\n\n${armText(c, arm)}\n\n回答引用的原文：\n${citesText(arm.check)}${missText(arm.misses)}`, "# 这次做哪一种\n\n逐条判要点。"].join("\n\n");
  const read = (text: string): PointVerdict[] | null => {
    const v = jsonIn<{ points?: { id?: unknown; verdict?: unknown; reason?: unknown }[] }>(text);
    if (!Array.isArray(v?.points)) return null;
    const got = new Map<number, PointVerdict>();
    for (const p of v.points) {
      const id = Number(p.id);
      const verdict = String(p.verdict);
      if (points.some((x) => x.id === id) && (verdict === "met" || verdict === "partial" || verdict === "missed")) got.set(id, { id, verdict, reason: truncate(String(p.reason ?? ""), 300) });
    }
    // Every point must be judged: a partial reading would score a different rubric.
    return got.size === points.length ? points.map((p) => got.get(p.id)!) : null;
  };
  const r = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测评判（${arm.cfg.label}）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, config: arm.cfg.key, mode: "points" }, profile, prompt, output: (text) => ({ points: read(text) }) });
  const verdicts = r.text === null ? null : read(r.text);
  if (!verdicts) return { points: [], score: null, runId: r.runId };
  return { points: verdicts, score: Math.round((verdicts.reduce((n, p) => n + POINT_SCORE[p.verdict], 0) / verdicts.length) * 1000) / 1000, runId: r.runId };
}

type Better = { better: "甲" | "乙" | "平"; reason: string; taskType: null };

export async function compareArms(app: App, ctx: RunContext, c: EvalCase, points: RubricPoint[], a: Arm, b: Arm, profile: AgentProfile) {
  const prompt = (first: Arm, second: Arm) => [
    caseHead(app, c, points),
    `# 甲的回答\n\n${armText(c, first)}\n\n甲引用的原文：\n${citesText(first.check)}${missText(first.misses)}`,
    `# 乙的回答\n\n${armText(c, second)}\n\n乙引用的原文：\n${citesText(second.check)}${missText(second.misses)}`,
    "# 这次做哪一种\n\n两份比较。",
  ].join("\n\n");
  const read = (text: string | null): Better | null => {
    const v = jsonIn<{ better?: string; reason?: string }>(text);
    return v?.better === "甲" || v?.better === "乙" || v?.better === "平" ? { better: v.better, reason: truncate(String(v.reason ?? ""), 300), taskType: null } : null;
  };
  const once = async (first: Arm, second: Arm, order: string) => {
    const r = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测对比（${order}）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, order, mode: "pair" }, profile, prompt: prompt(first, second), output: (text) => ({ verdict: read(text) }) });
    return { verdict: read(r.text), runId: r.runId };
  };
  // Order 1: 甲 = a, 乙 = b. Order 2: 甲 = b, 乙 = a. `combine` reads them from b's side.
  const ab = await once(a, b, `甲=${a.cfg.key}`);
  const ba = await once(b, a, `甲=${b.cfg.key}`);
  const combined = combine(ab.verdict, ba.verdict);
  const verdict = combined.verdict === "win" ? "b" : combined.verdict === "loss" ? "a" : "tie";
  const reason = combined.agree ? (ab.verdict?.reason ?? ba.verdict?.reason ?? "") : `两种顺序的结论不一致，记为持平${ab.verdict?.reason ? `（${ab.verdict.reason}）` : ""}`;
  return { verdict, agree: combined.agree, reason, runs: [ab.runId, ba.runId] };
}

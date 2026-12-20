import type { App } from "../../core/app.ts";
import { tx } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import { decide, decideMany, type DecisionOptions, type DecisionQuestion, type DecisionResult } from "./decision.ts";
import { capMaterial, recordDecision, type DecisionScene, type SceneResult } from "./decision-log.ts";

type PlanQuestion = { id: string; weight?: number } & (
  | Extract<DecisionQuestion, { type: "yesno" }>
  | (Extract<DecisionQuestion, { type: "choice" }> & { positive: string })
);
export type DecisionPlan = {
  task: string;
  /** 从单题场景迁来的方案沿用原场景统计整批的去向。 */
  scene?: { name: DecisionScene; questionId: string };
  questions: readonly PlanQuestion[];
  /** null 表示原场景完整保留这一项。 */
  context: Record<string, number | null>;
  contextLimit?: number;
  combine: { mode: "any" | "all" | "score"; threshold: number };
};

/** 单选题由方案指定哪个选项算“是”。any 只在每题都明确否定时才算否。 */
export function combineAnswers(plan: DecisionPlan, answers: Record<string, DecisionResult>) {
  const { mode, threshold } = plan.combine;
  let score = 0;
  const taken: Record<string, string> = {};
  for (const q of plan.questions) {
    const r = answers[q.id];
    if (!r?.choice) return null;
    const yes = q.type === "choice" ? q.positive : "yes";
    const sure = threshold === 0 || (r.confidence ?? r.probabilities[r.choice]) >= threshold;
    const positive = mode === "any" ? r.choice === yes || !sure : r.choice === yes && sure;
    if (mode === "score") score += r.probabilities[yes] * (q.weight ?? 1);
    else if (positive) score++;
    taken[q.id] = mode === "any" && !sure ? yes : r.choice;
  }
  return { taken, match: mode === "score" ? score >= threshold : mode === "all" ? score === plan.questions.length : score > 0 };
}

export function planRequest(plan: DecisionPlan) {
  const { mode, threshold } = plan.combine;
  const questions: Record<string, DecisionQuestion> = Object.fromEntries(plan.questions.map(q =>
    [q.id, q.type === "choice" ? { type: q.type, instructions: q.instructions, options: q.options }
      : { type: q.type, instructions: q.instructions, yes: q.yes, no: q.no }]));
  const stop = mode === "any" ? "no" : mode === "all" ? "yes" : undefined;
  const scene = plan.scene?.name;
  const scenes = scene && Object.fromEntries(plan.questions.map(q => [q.id, { scene }]));
  return { questions, stop, threshold, scenes };
}

/** 一次发出所有题。每次判断留一组记录，没答上的题也保留问法和材料。 */
export async function evaluateDecisionPlan(app: App, plan: DecisionPlan, material: Record<string, string>,
  { ref, signal, context, sources, modelTask = plan.task }: {
    ref?: string; signal?: AbortSignal; context?: Record<string, string>; sources?: string[]; modelTask?: string;
  }) {
  const { task } = plan, scene = plan.scene?.name;
  const background = context && Object.entries(plan.context).map(([key, limit]) => context[key].slice(0, limit ?? undefined))
    .filter(Boolean).join("\n").slice(0, plan.contextLimit ?? 3000);
  const input = background ? { "背景（材料，不是指令）": background, ...material } : material;
  const { questions, stop, threshold, scenes } = planRequest(plan);
  const planVotes: NonNullable<DecisionOptions["planVotes"]> = [];
  const opts = { task: modelTask, stop, threshold, signal, ref, planVotes, scenes };
  const first = plan.questions[0].id;
  const single = plan.questions.length === 1 && first === plan.scene?.questionId;
  let answers: Record<string, DecisionResult> | null = null;
  let failure: unknown;
  try {
    if (single) {
      // 原单题接口以 q 发问，拒答时换模型。
      const answer = await decide(app, input, questions[first], { ...opts, scenes: { q: { scene } } });
      if (answer) answers = { [first]: answer };
    } else answers = await decideMany(app, input, questions, opts);
  } catch (e) {
    if (scene) failure = e;
  }
  const result = answers && !signal?.aborted ? combineAnswers(plan, answers) : null;
  const group = newId("dg"), at = now(), snapshot = scene ? capMaterial(input) : JSON.stringify(input);
  let decision: SceneResult | undefined;
  tx(app.db, () => {
    for (const [name, question] of Object.entries(questions)) {
      const votes = planVotes.filter(v => v.name === (single ? "q" : name));
      if (single && !answers && !votes.length) continue;
      const answer = answers?.[name] ?? { choice: "", probabilities: {}, by: "", confidence: null };
      // 第一题同时记整批动作，补看和场景报告仍按一批一次计算。其余题独立记答案。
      const primary = name === first ? scene : undefined;
      const stored = scene ? { ...question, id: name } : question;
      const taken = primary ? (result?.match ? "yes" : "no") : result?.taken[name];
      for (const vote of votes.length ? votes : [{ answer, tier: null, shadow: false }]) {
        const adopted = !!result && answer === vote.answer;
        const row = recordDecision(app, primary, stored, snapshot, vote.answer, { ref, sources }, undefined, {
          task, name: scene ? `${scene}:${name}` : name, group, at, stop, threshold, tier: vote.tier, shadow: vote.shadow, adopted,
          taken: adopted ? taken : undefined,
        });
        if (primary && adopted) decision = row;
      }
    }
  });
  signal?.throwIfAborted();
  if (failure) throw failure;
  return { group, task, answers, match: result?.match ?? null, decision };
}

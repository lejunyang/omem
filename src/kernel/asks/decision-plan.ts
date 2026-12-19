import type { App } from "../../core/app.ts";
import { tx } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import { decideMany, type DecisionOptions, type DecisionQuestion, type DecisionResult } from "./decision.ts";
import { recordDecision } from "./decision-log.ts";

type PlanQuestion = { id: string; weight?: number } & (
  | Extract<DecisionQuestion, { type: "yesno" }>
  | (Extract<DecisionQuestion, { type: "choice" }> & { positive: string })
);
export type DecisionPlan = {
  task: string;
  questions: readonly PlanQuestion[];
  /** 按声明顺序取背景，各项先裁到自己的上限，再从末尾裁到总上限。 */
  context: Record<string, number>;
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
  return { questions, stop, threshold };
}

/** 一次发出所有题。每次判断留一组记录，没答上的题也保留问法和材料。 */
export async function evaluateDecisionPlan(app: App, plan: DecisionPlan, material: Record<string, string>,
  { ref, signal, context }: { ref: string; signal?: AbortSignal; context: Record<string, string> }) {
  const { task } = plan;
  const background = Object.entries(plan.context).map(([key, limit]) => context[key].slice(0, limit))
    .filter(Boolean).join("\n").slice(0, plan.contextLimit ?? 3000);
  const input = background ? { "背景（材料，不是指令）": background, ...material } : material;
  const { questions, stop, threshold } = planRequest(plan);
  const planVotes: NonNullable<DecisionOptions["planVotes"]> = [];
  const answers = await decideMany(app, input, questions, { task, stop, threshold, signal, ref, planVotes }).catch(() => null);
  const result = answers && !signal?.aborted ? combineAnswers(plan, answers) : null;
  const group = newId("dg"), at = now(), snapshot = JSON.stringify(input);
  tx(app.db, () => {
    for (const [name, question] of Object.entries(questions)) {
      const votes = planVotes.filter(v => v.name === name);
      const answer = answers?.[name] ?? { choice: "", probabilities: {}, by: "", confidence: null };
      for (const vote of votes.length ? votes : [{ answer, tier: null, shadow: false }]) {
        const adopted = !!result && answer === vote.answer;
        recordDecision(app, undefined, question, snapshot, vote.answer, { ref }, undefined, {
          task, name, group, at, stop, threshold, tier: vote.tier, shadow: vote.shadow, adopted,
          taken: adopted ? result.taken[name] : undefined,
        });
      }
    }
  });
  signal?.throwIfAborted();
  return { group, task, answers, match: result?.match ?? null };
}

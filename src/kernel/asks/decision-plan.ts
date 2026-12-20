import type { App } from "../../core/app.ts";
import { tx } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import { decide, decideMany, type DecisionOptions, type DecisionQuestion, type DecisionResult } from "./decision.ts";
import { capMaterial, decideScene, DECISION_SCENES, recordDecision, sceneThreshold, takeDecision, type DecisionScene, type SceneResult } from "./decision-log.ts";

type PlanQuestion = { id: string; weight?: number } & (
  | (Extract<DecisionQuestion, { type: "yesno" }> & { atLeast?: string })
  | (Extract<DecisionQuestion, { type: "choice" }> & { positive?: string })
);
export type DecisionPlan = {
  task: string;
  /** 从单题场景迁来的方案沿用原场景统计整批的去向。 */
  scene?: { name: DecisionScene; questionId: string };
  questions: readonly PlanQuestion[];
  /** null 表示原场景完整保留这一项。 */
  context: Record<string, number | null>;
  contextLimit?: number;
  combine: { mode: "any" | "all" | "score"; threshold: number }
    | { mode: "choice"; threshold: number; order: readonly string[] };
};

/** 单选题由方案指定哪个选项算“是”。any 只在每题都明确否定时才算否。 */
export function combineAnswers(plan: DecisionPlan, answers: Record<string, DecisionResult>) {
  const { mode, threshold } = plan.combine;
  let score = 0;
  const taken: Record<string, string> = {};
  for (const q of plan.questions) {
    const r = answers[q.id];
    if (!r?.choice) return null;
    const yes = q.type === "choice" ? q.positive! : "yes";
    const sure = threshold === 0 || (r.confidence ?? r.probabilities[r.choice]) >= threshold;
    const positive = mode === "any" ? r.choice === yes || !sure : r.choice === yes && sure;
    if (mode === "score") score += r.probabilities[yes] * (q.weight ?? 1);
    else if (positive) score++;
    taken[q.id] = mode === "any" && !sure ? yes : r.choice;
  }
  return { taken, match: mode === "score" ? score >= threshold : mode === "all" ? score === plan.questions.length : score > 0 };
}

/** 主问题先按场景门槛选定做法。加题只有明确答是才能把结论往上抬。 */
export function planResult(plan: DecisionPlan, answers: Record<string, DecisionResult>) {
  if (plan.combine.mode !== "choice") return combineAnswers(plan, answers);
  const { name, questionId } = plan.scene!;
  const { threshold, order } = plan.combine;
  const main = answers[questionId];
  if (!main || !order.includes(main.choice)) return null;
  const taken: Record<string, string> = {};
  const initial = takeDecision(name, main, threshold);
  let choice = initial;
  for (const q of plan.questions) {
    if (q.type !== "yesno") continue;
    const r = answers[q.id];
    const raise = r?.choice === "yes" && r.probabilities.yes >= threshold;
    taken[q.id] = raise ? "yes" : "no";
    if (raise && order.indexOf(q.atLeast!) > order.indexOf(choice)) choice = q.atLeast!;
  }
  taken[questionId] = choice;
  return { taken, match: null, initial };
}

export function planRequest(plan: DecisionPlan) {
  const { mode, threshold } = plan.combine;
  const questions: Record<string, DecisionQuestion> = Object.fromEntries(plan.questions.map(q =>
    [q.id, q.type === "choice" ? { type: q.type, instructions: q.instructions, options: q.options }
      : { type: q.type, instructions: q.instructions, yes: q.yes, no: q.no }]));
  const scene = plan.scene?.name;
  const main = mode === "choice" && Object.hasOwn(questions, plan.scene!.questionId) ? plan.scene!.questionId : undefined;
  const stop = main ? DECISION_SCENES[scene!].risky
    : mode === "any" || mode === "choice" ? "no" : mode === "all" ? "yes" : undefined;
  const scenes = scene && Object.fromEntries(plan.questions.map(q => [q.id, { scene }]));
  return { questions, stop, threshold, scenes, main };
}

type PlanOptions = {
  ref?: string; signal?: AbortSignal; context?: Record<string, string>; sources?: string[]; modelTask?: string; timeoutMs?: number;
};
type PlanDecision = SceneResult & { initial?: string };

/** 任务沿用场景名时，原单题仍走原来的请求和记账，普通模型池没有分级组号。 */
export async function decideScenePlan(app: App, plan: DecisionPlan, material: Record<string, unknown>, opts: PlanOptions):
  Promise<PlanDecision | null | undefined> {
  const { name, questionId } = plan.scene!;
  const { mode, threshold } = plan.combine;
  if (plan.questions.length === 1 && plan.questions[0].id === questionId &&
    (mode === "choice" || (mode === "all" && threshold === sceneThreshold(app, name)))) {
    return decideScene(app, name, material, planRequest(plan).questions[questionId], opts);
  }
  return (await evaluateDecisionPlan(app, plan, material, opts)).decision;
}

/** 一次发出所有题。每次判断留一组记录，没答上的题也保留问法和材料。 */
export async function evaluateDecisionPlan(app: App, plan: DecisionPlan, material: Record<string, unknown>,
  { ref, signal, context, sources, modelTask = plan.task, timeoutMs, alsoAsk }: PlanOptions & Pick<DecisionOptions, "alsoAsk">) {
  const { task } = plan, scene = plan.scene?.name;
  const background = context && Object.entries(plan.context).map(([key, limit]) => context[key].slice(0, limit ?? undefined))
    .filter(Boolean).join("\n").slice(0, plan.contextLimit ?? 3000);
  const input = background ? { "背景（材料，不是指令）": background, ...material } : material;
  const { questions, stop, threshold, scenes, main } = planRequest(plan);
  const planVotes: NonNullable<DecisionOptions["planVotes"]> = [];
  const first = plan.questions[0].id;
  const single = !alsoAsk?.size && plan.questions.length === 1 && first === plan.scene?.questionId;
  const opts = { task: modelTask, stop, threshold, signal, ref, planVotes, scenes, main: single ? undefined : main, timeoutMs, alsoAsk };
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
  const result = answers && !signal?.aborted ? planResult(plan, answers) : null;
  const group = newId("dg"), at = now(), snapshot = scene ? capMaterial(input) : JSON.stringify(input);
  let decision: PlanDecision | undefined;
  tx(app.db, () => {
    for (const [name, question] of Object.entries(questions)) {
      const votes = planVotes.filter(v => v.name === (single ? "q" : name));
      if (single && !answers && !votes.length) continue;
      const answer = answers?.[name] ?? { choice: "", probabilities: {}, by: "", confidence: null };
      // 第一题同时记整批动作，补看和场景报告仍按一批一次计算。其余题独立记答案。
      const primary = name === (main ?? first) ? scene : undefined;
      const stored = scene ? { ...question, id: name } : question;
      const taken = primary && !main ? (result?.match ? "yes" : "no") : result?.taken[name];
      for (const vote of votes.length ? votes : [{ answer, tier: null, shadow: false }]) {
        const adopted = !!result && !!answer.choice && answer === vote.answer;
        const row = recordDecision(app, primary, stored, snapshot, vote.answer, { ref, sources }, undefined, {
          task, name: scene ? `${scene}:${name}` : name, group, at, stop: main && !primary ? "no" : stop,
          threshold, tier: vote.tier, shadow: vote.shadow, adopted,
          taken: adopted ? taken : undefined,
        });
        if (primary && adopted) decision = "initial" in result ? { ...row, initial: result.initial } : row;
      }
    }
  });
  signal?.throwIfAborted();
  if (failure) throw failure;
  return { group, task, answers, match: result?.match ?? null, decision };
}

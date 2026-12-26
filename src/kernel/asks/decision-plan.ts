import type { App } from "../../core/app.ts";
import { tx } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import { decide, decideMany, type DecisionOptions, type DecisionQuestion, type DecisionResult } from "./decision.ts";
import { capMaterial, decideScene, DECISION_SCENES, recordDecision, sceneThreshold, takeDecision, type DecisionScene, type SceneResult } from "./decision-log.ts";

type PlanQuestion = { id: string; weight?: number } & (
  /** `pick`：答是（把握达到门槛）就按哪个结论处理。主问题方案填它的选项，几道题合起来算的方案只能填 no（答是就不做）。 */
  | (Extract<DecisionQuestion, { type: "yesno" }> & { pick?: string })
  /** `aside`：答案只交给调用方当提示，不影响结论。选项由调用方按这一批补上。 */
  | (Extract<DecisionQuestion, { type: "choice" }> & { positive?: string; aside?: true })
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
    /** 一道主问题定结论，加的题可以改它。order 从最不打扰人的排到最要管的。 */
    | { mode: "choice"; threshold: number; order: readonly string[] };
};
/** 答是就不做的题：不参加合起来算，只有明确答是才生效。 */
const isVeto = (q: PlanQuestion) => q.type === "yesno" && q.pick === "no";

/** 单选题由方案指定哪个选项算“是”。any 只在每题都明确否定时才算否。 */
export function combineAnswers(plan: DecisionPlan, answers: Record<string, DecisionResult>) {
  const { mode, threshold } = plan.combine;
  let score = 0, counted = 0, vetoed = false;
  const taken: Record<string, string> = {};
  for (const q of plan.questions) {
    const r = answers[q.id];
    if (!r?.choice) return null;
    const yes = q.type === "choice" ? q.positive! : "yes";
    const sure = threshold === 0 || (r.confidence ?? r.probabilities[r.choice]) >= threshold;
    if (isVeto(q)) {
      const veto = r.choice === "yes" && sure;
      taken[q.id] = veto ? "yes" : "no";
      vetoed ||= veto;
      continue;
    }
    counted++;
    const positive = mode === "any" ? r.choice === yes || !sure : r.choice === yes && sure;
    if (mode === "score") score += r.probabilities[yes] * (q.weight ?? 1);
    else if (positive) score++;
    taken[q.id] = mode === "any" && !sure ? yes : r.choice;
  }
  return { taken, match: !vetoed && (mode === "score" ? score >= threshold : mode === "all" ? score === counted : score > 0) };
}

/** 主问题先按场景门槛选定做法。加的题明确答是时按它写的结论处理，几道题同时答是取更要管的那个。 */
export function planResult(plan: DecisionPlan, answers: Record<string, DecisionResult>) {
  if (plan.combine.mode !== "choice") return combineAnswers(plan, answers);
  const { name, questionId } = plan.scene!;
  const { threshold, order } = plan.combine;
  const main = answers[questionId];
  if (!main || !order.includes(main.choice)) return null;
  const taken: Record<string, string> = {};
  const initial = takeDecision(name, main, threshold);
  let picked: string | undefined;
  for (const q of plan.questions) {
    if (q.type !== "yesno" || q.id === questionId) continue;
    const r = answers[q.id];
    const sure = r?.choice === "yes" && r.probabilities.yes >= threshold;
    taken[q.id] = sure ? "yes" : "no";
    if (sure && order.indexOf(q.pick!) > order.indexOf(picked ?? "")) picked = q.pick!;
  }
  taken[questionId] = picked ?? initial;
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
  /** 替谁判，方案也要是这个人的（`effectiveDecisionPlan`）。 */
  userId?: string;
  ref?: string; signal?: AbortSignal; context?: Record<string, string>; sources?: string[]; modelTask?: string; timeoutMs?: number;
};
type PlanDecision = SceneResult & { initial?: string };

/** 任务沿用场景名时，原单题仍走原来的请求和记账，普通模型池没有分级组号。 */
export async function decideScenePlan(app: App, plan: DecisionPlan, material: Record<string, unknown>, opts: PlanOptions):
  Promise<PlanDecision | null | undefined> {
  const { name, questionId } = plan.scene!;
  const { mode, threshold } = plan.combine;
  if (plan.questions.length === 1 && plan.questions[0].id === questionId &&
    (mode === "choice" || (mode === "all" && threshold === await sceneThreshold(app, name, opts.userId ?? null)))) {
    return decideScene(app, name, material, planRequest(plan).questions[questionId], opts);
  }
  return (await evaluateDecisionPlan(app, plan, material, opts)).decision;
}

/** 一次发出所有题。每次判断留一组记录，没答上的题也保留问法和材料。没有场景的方案不抛错，`failure` 是模型都没答上的原因。 */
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
    failure = e;
  }
  const result = answers && !signal?.aborted ? planResult(plan, answers) : null;
  const group = newId("dg"), at = now(), snapshot = scene ? capMaterial(input) : JSON.stringify(input);
  let decision: PlanDecision | undefined;
  await tx(app.db, async () => {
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
        const row = await recordDecision(app, primary, stored, snapshot, vote.answer, { ref, sources }, undefined, {
          task, name: scene ? `${scene}:${name}` : name, group, at, stop: main && !primary ? "no" : stop,
          threshold, tier: vote.tier, shadow: vote.shadow, adopted,
          taken: adopted ? taken : undefined,
        });
        if (primary && adopted) decision = "initial" in result ? { ...row, initial: result.initial } : row;
      }
    }
  });
  signal?.throwIfAborted();
  if (scene && failure) throw failure;
  return { group, task, answers, match: result?.match ?? null, decision, failure };
}

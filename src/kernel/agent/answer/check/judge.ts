// 交给决策模型的几个问题：每题在“做到”和“没做到”两种样子里选一个，写了 na 的多一个“不适用”。docs/v2/kernel/output-check.md 第 4 节。
import type { App } from "../../../../core/app.ts";
import { decideMany, type DecisionQuestion, type DecisionResult } from "../../../asks/decision.ts";
import { decideSceneMany, sceneThreshold, takeDecision } from "../../../asks/decision-log.ts";
import type { Audience, Question, Template } from "../files.ts";
import type { Looked, Problem } from "./inspect.ts";

const SCENE = "output-check";
/** 一次最多问几题，和 decideMany 的上限一样；模板的在前。 */
const MAX_QUESTIONS = 8;
/** 一次最多给模型看这么多字。 */
const MAX_CHARS = 4000;
/** 总共等这么久；配了几个模型时，一个这么久没答就换下一个。 */
const TOTAL_MS = 8000, EACH_MS = 5000;

/** 一题的答案。`failed`：有足够的把握没做到。 */
export type Verdict = { ask: string; said: "做到" | "没做到" | "不适用"; sure: number | null; failed: boolean };
/** `missing`：没问成的原因，这时只用程序筛的结果。 */
export type Judged = { answers: Verdict[]; problems: Problem[]; missing?: string };
type Asker = Pick<Template, "checks">;
type Reader = Pick<Audience, "name" | "description" | "checks"> | undefined;
type Judgeable = Question & { yes: string; no: string };
const SAID = { yes: "做到", no: "没做到", na: "不适用" } as const;

/** `runId`：记进决策记录；试一试没有运行，不留记录。 */
export async function judge(app: App, looked: Looked, template: Asker, reader: Reader, runId: string | null): Promise<Judged> {
  const asked = [...template.checks, ...reader?.checks ?? []].filter((q): q is Judgeable => !!q.yes && !!q.no).slice(0, MAX_QUESTIONS);
  if (!asked.length) return { answers: [], problems: [] };
  const who = reader ? `读的人是${reader.name}${reader.description ? `：${reader.description}` : ""}。` : "";
  const questions = Object.fromEntries(asked.map((q, i): [string, DecisionQuestion] => [`q${i + 1}`,
    { type: "choice", instructions: who + q.ask, options: { yes: q.yes, no: q.no, ...(q.na ? { na: q.na } : {}) } }]));
  const material = { 第一句: looked.first, 全文: looked.body.slice(0, MAX_CHARS) };
  const limits = { timeoutMs: EACH_MS, signal: AbortSignal.timeout(TOTAL_MS) };
  let results: Record<string, DecisionResult> | null;
  try {
    results = runId
      ? await decideSceneMany(app, material, Object.fromEntries(Object.entries(questions).map(([name, question]) => [name, { question, scene: SCENE }])), { task: SCENE, ref: runId, ...limits })
      : await decideMany(app, material, questions, { task: `${SCENE}-try`, ...limits });
  } catch (e) { return { answers: [], problems: [], missing: (e as Error).message }; }
  if (!results) return { answers: [], problems: [], missing: "没有可用的决策模型" };
  const threshold = sceneThreshold(app, SCENE);
  const answers = asked.map((q, i): Verdict => {
    const r = results[`q${i + 1}`];
    return { ask: q.ask, said: SAID[r.choice as keyof typeof SAID], sure: r.probabilities[r.choice] ?? null, failed: takeDecision(SCENE, r, threshold) === "no" };
  });
  return { answers, problems: asked.flatMap((q, i) => answers[i].failed ? [{ rule: "question", text: `${q.ask}：没做到，现在是“${q.no}”，要写成“${q.yes}”` }] : []) };
}

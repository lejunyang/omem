// 交给决策模型的几个问题：每题在“做到”和“没做到”两种样子里选一个，写了 na 的多一个“不适用”。docs/v2/kernel/output-check.md 第 4 节。
import type { App } from "../../../../core/app.ts";
import { decideMany, type DecisionQuestion, type DecisionResult } from "../../../asks/decision.ts";
import { decideSceneMany, sceneThreshold, takeDecision } from "../../../asks/decision-log.ts";
import type { Audience, Question, Template } from "../files.ts";
import type { Looked } from "./inspect.ts";

const SCENE = "output-check";
/** 一次最多问几题，和 decideMany 的上限一样；模板的在前。 */
const MAX_QUESTIONS = 8;
/** 一次最多给模型看这么多字。 */
const MAX_CHARS = 4000;
/** 总共等这么久；配了几个模型时，一个这么久没答就换下一个。 */
const TOTAL_MS = 8000, EACH_MS = 5000;

/** 没过的一条。`text` 给写的人看：哪里没做到；`facts` 是改后多出来的数字和链接，`words` 是那几个。 */
export type Problem = { rule: "question" | "facts"; text: string; words?: string[] };
/** 一题的答案。`failed`：有足够的把握没做到。 */
export type Verdict = { ask: string; said: "做到" | "没做到" | "不适用"; sure: number | null; failed: boolean };
/** `missing`：没问成的原因，这时等于没查。 */
export type Judged = { answers: Verdict[]; problems: Problem[]; missing?: string };
type Asker = Pick<Template, "checks">;
type Reader = Pick<Audience, "name" | "description" | "checks"> | undefined;
type Judgeable = Question & { yes: string; no: string };
const SAID = { yes: "做到", no: "没做到", na: "不适用" } as const;

/**
 * 一次问完。要对照对方要的那几题另发一次，`request` 只进那一次的材料：给每一题都带上时，“第一句说了要不要处理吗”这类题会漏掉一大半。
 * 没有 `request` 时那几题不问。`runId`：记进决策记录；试一试没有运行，不留记录。
 */
export async function judge(app: App, looked: Looked, template: Asker, reader: Reader, request: string, runId: string | null): Promise<Judged> {
  const asked = [...template.checks, ...reader?.checks ?? []].filter((q): q is Judgeable => !!q.yes && !!q.no && (!q.request || !!request)).slice(0, MAX_QUESTIONS);
  if (!asked.length) return { answers: [], problems: [] };
  const who = reader ? `读的人是${reader.name}${reader.description ? `：${reader.description}` : ""}。` : "";
  const named = asked.map((q, i) => ({ ...q, name: `q${i + 1}` })), limits = { timeoutMs: EACH_MS, signal: AbortSignal.timeout(TOTAL_MS) };
  const text = { 第一句: looked.first, 全文: looked.body.slice(0, MAX_CHARS) };
  const put = async (some: typeof named, material: Record<string, string>) => {
    if (!some.length) return {};
    const questions = Object.fromEntries(some.map((q): [string, DecisionQuestion] => [q.name,
      { type: "choice", instructions: who + q.ask, options: { yes: q.yes, no: q.no, ...(q.na ? { na: q.na } : {}) } }]));
    return runId
      ? decideSceneMany(app, material, Object.fromEntries(Object.entries(questions).map(([name, question]) => [name, { question, scene: SCENE }])), { task: SCENE, ref: runId, ...limits })
      : decideMany(app, material, questions, { task: `${SCENE}-try`, ...limits });
  };
  let parts: (Record<string, DecisionResult> | null)[];
  try {
    parts = await Promise.all([put(named.filter(q => !q.request), text), put(named.filter(q => q.request), { 对方要的: request, ...text })]);
  } catch (e) { return { answers: [], problems: [], missing: (e as Error).message }; }
  if (parts.includes(null)) return { answers: [], problems: [], missing: "没有可用的决策模型" };
  const results: Record<string, DecisionResult> = Object.assign({}, ...parts), threshold = await sceneThreshold(app, SCENE, null);
  const answers = named.map((q): Verdict => {
    const r = results[q.name];
    return { ask: q.ask, said: SAID[r.choice as keyof typeof SAID], sure: r.probabilities[r.choice] ?? null, failed: takeDecision(SCENE, r, threshold) === "no" };
  });
  return { answers, problems: asked.flatMap((q, i) => answers[i].failed ? [{ rule: "question", text: `${q.ask}：没做到，现在是“${q.no}”，要写成“${q.yes}”` }] : []) };
}

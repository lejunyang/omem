import type { App } from "../../../../../src/core/app.ts";
import { setKey } from "../../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";

type Asked = { questions: { name: string; instructions: string; choices: { value: string }[] }[] };
/** 假的决策模型：`fails` 看了问题和材料说没做到，就选“没做到”。用完 `setDecisionFetchForTests(null)`。 */
export function fakeDecisions(app: App, fails: (ask: string, material: string) => boolean) {
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
    const { questions, ...material } = JSON.parse(String(init.body)) as Asked;
    return new Response(JSON.stringify({ answers: questions.map(q => {
      const no = q.choices.some(c => c.value === "no") && fails(q.instructions, JSON.stringify(material)), choice = no ? "no" : q.choices[0].value;
      return { type: "choice", name: q.name, choice, confidence: 0.9, probabilities: q.choices.map(c => ({ value: c.value, probability: c.value === choice ? 0.9 : 0.1 / (q.choices.length - 1) })) };
    }) }));
  }) as unknown as typeof fetch);
}

/** 测试用的一题，和它没做到时写给 Agent 的那一句。 */
export const CONCLUSION = { ask: "第一句写了结论吗", yes: "写了结论", no: "只有现象" };
export const NO_CONCLUSION = "第一句写了结论吗：没做到，现在是“只有现象”，要写成“写了结论”";
/** 第一句以“【排查结论】”这类栏目名开头的算没写结论。 */
export const noConclusion = (ask: string, material: string) => ask.includes(CONCLUSION.ask) && /第一句[^【]{0,12}【/.test(material);

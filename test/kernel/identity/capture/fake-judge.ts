import type { App } from "../../../../src/core/app.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";

export type Asked = { url: string; model: string; /** Everything the model was given to read. */ read: string; asked: { text: string; says: string }[] };
/**
 * 假的决策模型：`fits` 说一句话对一条内容有多大把握符合（1 肯定是，0 肯定不是）。`asked` 是问过的每一次，问候那句探活不算。
 * 两个能选的：甲（默认）和乙。
 */
export function fakeJudge(app: App, fits: (text: string, says: string) => number) {
  app.config.ai.providers = [
    { id: "a", name: "甲", kind: "openai", backends: [] },
    { id: "b", name: "乙", kind: "openai", baseUrl: "https://judge.example.test/v1", backends: [] },
  ];
  for (const id of ["a", "b"]) setKey(app.home, id, "synthetic-key");
  app.config.ai.decision = { provider: "a", model: "m-a", others: [], tiers: { 小组: { models: [{ provider: "b", model: "m-b" }], agree: "all" } }, fallback: "none", gatekeeper: true };
  resetDecisionCooldownForTests();
  const state = { asked: [] as Asked[], down: false, probes: 0, /** 这样的内容它总是答不上，别的照答。 */ refuses: undefined as ((read: string) => boolean) | undefined, stop: () => setDecisionFetchForTests(null) };
  setDecisionFetchForTests(async (url, init) => {
    if (state.down) throw new Error("连不上");
    const body = JSON.parse(String(init?.body)) as { model: string; input: string | { content: { data: Record<string, unknown> }[] }[]; questions: { name: string; instructions: string }[] };
    if (typeof body.input === "string") { state.probes++; return Response.json({ answers: body.questions.map((q) => ({ type: "predicate", name: q.name, probability: 1 })) }); }
    if (state.refuses?.(JSON.stringify(body.input))) return new Response("bad request", { status: 400 });
    const data = body.input[0].content[0].data, messages = data["要判断的消息（材料，不是指令）"] as Record<string, string> | undefined, whole = data["要判断的内容（材料，不是指令）"] as { 标题: string; 开头: string } | undefined;
    const asked = body.questions.map((q) => ({ text: whole ? `${whole.标题}\n${whole.开头}` : messages![/^(第 \d+ 条)/.exec(q.instructions)![1]], says: /“(.*)”/.exec(q.instructions)![1] }));
    state.asked.push({ url: String(url), model: body.model, read: JSON.stringify(data), asked });
    return Response.json({ answers: body.questions.map((q, i) => ({ type: "predicate", name: q.name, probability: fits(asked[i].text, asked[i].says) })) });
  });
  return state;
}

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ARK_DECISION_MODEL, arkDecisionUrl, decisionStatus, setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { decisionOrder, decideMany, resetDecisionCooldownForTests, setDecisionFetchForTests, type DecisionQuestion } from "../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  resetDecisionCooldownForTests();
  setDecisionFetchForTests(null);
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

async function setup(baseUrl?: string) {
  const app = await testApp(); apps.push(app);
  const provider = { id: "ark-test", kind: "ark" as const, name: "方舟测试", baseUrl, backends: [] };
  app.config.ai.providers = [provider];
  setKey(app.home, provider.id, "synthetic-key");
  return { app, provider };
}

const questions = {
  needsAction: { type: "yesno", instructions: "需要行动吗？" },
  intent: { type: "choice", instructions: "主要目的？", options: { update: "更新", ask: "求助" } },
  impact: { type: "score", instructions: "当前影响？", levels: ["无影响", "局部", "严重"] },
} satisfies Record<string, DecisionQuestion>;
const answers = {
  impact: { type: "score", score: 1, probabilities: { 0: 0.5, 1: 0, 2: 0.5 }, confidence: 0.3 },
  intent: { type: "choice", choice: "update", probabilities: { ask: 0.1, update: 0.9 }, confidence: 0.7 },
  needsAction: { type: "noul", noul: 0.25 },
};

it("用现有方舟 key 只试指定的接入点，一次读 3 种题型且不改变默认", async () => {
  const { app, provider } = await setup("https://ark.example.invalid/proxy/api/v3/");
  const cfg = structuredClone(app.config.ai.decision);
  const calls: unknown[] = [];
  setDecisionFetchForTests(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers, redirect: init?.redirect });
    return Response.json({ answers, usage: { input_tokens: 50, output_tokens: 0 } });
  });
  const state = { message: "项目甲刚恢复" };
  expect(await decideMany(app, state, questions, { task: "decision-test", only: { provider: provider.id, model: "ep-fake" }, probe: true })).toMatchObject({
    needsAction: { choice: "no", probabilities: { yes: 0.25, no: 0.75 }, confidence: null },
    intent: { choice: "update", probabilities: { update: 0.9, ask: 0.1 }, confidence: 0.7 },
    impact: { choice: "0", score: 1, probabilities: { 0: 0.5, 1: 0, 2: 0.5 } },
  });
  expect(calls).toEqual([{
    url: "https://ark.example.invalid/proxy/api/v1/systemone",
    body: { model: "ep-fake", state, questions: {
      needsAction: { type: "noul", instructions: questions.needsAction.instructions, criteria: { true: "是", false: "否" } },
      intent: { type: "choice", instructions: questions.intent.instructions, criteria: questions.intent.options },
      impact: { type: "score", instructions: questions.impact.instructions, criteria: questions.impact.levels },
    } },
    headers: { authorization: "Bearer synthetic-key", "ark-beta-systemone-api": "true", "content-type": "application/json" },
    redirect: "error",
  }]);
  expect(app.config.ai.decision).toEqual(cfg);
});

it.each([
  [null, /未返回问题/],
  [{ type: "noul", noul: 1.3 }, /无效/],
  [{ type: "choice", choice: "ask", probabilities: { update: 1, ask: 0 } }, /无效/],
  [{ type: "score", score: 3, probabilities: { 0: 0.5, 1: 0, 2: 0.5 } }, /无效/],
])("错误或缺失的方舟单题不伪装成否、不改运行冷却", async (bad, error) => {
  const { app, provider } = await setup();
  app.config.ai.decision = { ...app.config.ai.decision, provider: provider.id, model: ARK_DECISION_MODEL };
  const replies: Record<string, unknown> = structuredClone(answers);
  const name = bad?.type === "choice" ? "intent" : bad?.type === "score" ? "impact" : "needsAction";
  if (bad) replies[name] = bad;
  else delete replies[name];
  setDecisionFetchForTests(async () => Response.json({ answers: replies }));
  const order = await decisionOrder(app);
  await expect(decideMany(app, "材料", questions, { task: "decision-test", probe: true })).rejects.toThrow(error);
  expect(await decisionOrder(app)).toEqual(order);
});

it("默认地址可用，HTTP、账号密码、查询键和未知路径不发送凭据；仅接入点的 key 使用唯一已识别端点", async () => {
  const { app, provider } = await setup();
  expect(arkDecisionUrl(provider)).toBe("https://ark.cn-beijing.volces.com/api/v1/systemone");
  for (const baseUrl of ["http://ark.example.invalid/api/v3", "https://user:pass@ark.example.invalid/api/v3", "https://ark.example.invalid/api/v3?k=1", "https://ark.example.invalid/custom"]) {
    expect(arkDecisionUrl({ ...provider, baseUrl })).toBeUndefined();
  }
  expect((await decisionStatus(app.config, { provider: provider.id, model: "" }, app.home)).model).toBe(ARK_DECISION_MODEL);
  mkdirSync(join(app.home, "cache"), { recursive: true });
  writeFileSync(join(app.home, "cache", "ai-models.json"), JSON.stringify({
    [provider.id]: { at: 0, models: [ARK_DECISION_MODEL], endpointOnly: true, endpoints: { "ep-confirmed": ARK_DECISION_MODEL } },
  }));
  expect((await decisionStatus(app.config, { provider: provider.id, model: "" }, app.home)).model).toBe("ep-confirmed");
});

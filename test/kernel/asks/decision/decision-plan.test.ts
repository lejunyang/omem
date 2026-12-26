import { afterAll, beforeAll, expect, it } from "vitest";
import { all } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { evaluateDecisionPlan, type DecisionPlan } from "../../../../src/kernel/asks/decision-plan.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { testApp, testHome } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const questions = [
  { id: "due", type: "yesno", instructions: "今天到期吗？", weight: 2 },
  { id: "urgency", type: "choice", instructions: "有多急？", positive: "urgent", options: { urgent: "紧急", normal: "普通" } },
] as const;
const inputs: Record<string, string>[] = [];
let probability = 0.8;
beforeAll(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "openai" }], decision: { provider: "demo", model: "a" },
  } }));
  setKey(app.home, "demo", "demo-key");
  setDecisionFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    inputs.push(body.input[0].content[0].data);
    return Response.json({ answers: [
      { name: "due", type: "predicate", probability },
      { name: "urgency", type: "choice", choice: "urgent", probabilities: [
        { value: "urgent", probability: 0.7 }, { value: "normal", probability: 0.3 },
      ] },
    ] });
  });
});
afterAll(() => {
  setDecisionFetchForTests(null);
  app.db.close();
});

function evaluate(combine: DecisionPlan["combine"]) {
  return evaluateDecisionPlan(app, {
    task: "decision-test", questions, combine, context: { chat: 4, people: 100, items: 2900, findings: 200, pace: 5 },
  }, { 新行: "今天交付" }, { ref: "batch", context: {
    chat: "项目协调群", people: "小林", items: "事".repeat(2900), findings: "果".repeat(200), pace: "常规", other: "不在方案里",
  } });
}

it("all 要求每题肯定且达到门槛，单选按指定选项判定", async () => {
  for (const p of [0.8, 0.6, 0.2]) {
    probability = p;
    const result = await evaluate({ mode: "all", threshold: 0.7 });
    expect(result.match).toBe(p === 0.8);
    expect(result.answers?.urgency.choice).toBe("urgent");
  }
});

it("score 对各题肯定概率加权求和，达到门槛才算", async () => {
  probability = 0.2;
  expect((await evaluate({ mode: "score", threshold: 1.1 })).match).toBe(true);
  expect((await evaluate({ mode: "score", threshold: 1.11 })).match).toBe(false);
});

it("按方案挑选和裁剪背景，末尾先裁，两题同一次请求和快照", async () => {
  inputs.length = 0;
  const { group } = await evaluate({ mode: "any", threshold: 0.7 });
  expect(inputs).toEqual([{ "背景（材料，不是指令）": ("项目协调\n小林\n" + "事".repeat(2900) + "\n" + "果".repeat(200)).slice(0, 3000), 新行: "今天交付" }]);
  const rows = await all<{ material: string }>(app.db, "select material from decisions where group_id=?", group);
  expect(rows.map(r => JSON.parse(r.material))).toEqual([inputs[0], inputs[0]]);
});

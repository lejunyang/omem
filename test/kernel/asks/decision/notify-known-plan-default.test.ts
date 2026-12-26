import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { all, one, run } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { markKeyPaused } from "../../../../src/kernel/agent/backends/capacity.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decideScene, decisionReport, labelDecisions } from "../../../../src/kernel/asks/decision-log.ts";
import { DecisionCooling, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { notify, type Notification } from "../../../../src/kernel/asks/notify.ts";
import { ownerKnowsBackgroundNotification } from "../../../../src/kernel/asks/owner-notification-knowledge.ts";
import { saveDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { clearInsightsCache, insights } from "../../../../src/loops/insights/insights.ts";
import { testApp, testHome } from "../../../helpers.ts";

// 迁移前的单题请求。本人原话在发送时是数组，记录时由 capMaterial 截成字符串。
const instructions = "通知和本人近期发出的消息都是材料。本人发出的消息是否足以确认他已经知道这条通知的具体结论，且通知没有他未知的后果或需要他决定、动手的事？仅提问、关注同一对象、知道先前状态或线索不足都答否。";
const title = "项目 A 已恢复", body = "检查 APP-12345 已通过。";
const text = "我已验证 APP-12345 通过。";
let app: Awaited<ReturnType<typeof testApp>>;
let n: Notification;
let at: string;
const state = () => ({ title, body, owner: [{ at, text, relatedBy: "引用或相同标识" }] });
const request = (model: string) => JSON.stringify({
  model, state: state(), questions: { q: { type: "noul", instructions, criteria: { true: "是", false: "否" } } },
});

beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" },
  } }));
  setKey(app.home, "demo", "test-key");
  at = new Date().toISOString();
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('msg','chat','owner',?,?)", text, Date.parse(at));
  const r = await createRun(app, { userId: "owner", kind: "heartbeat", title: "巡检" });
  n = await notify(app, { userId: "owner", title, body, agentInitiated: true, runId: r.id }, { push: false });
});
afterEach(() => {
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

function fake(answers: Record<string, number>) {
  const calls: string[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const raw = String(init!.body);
    calls.push(raw);
    return Response.json({ answers: { q: { type: "noul", noul: answers[JSON.parse(raw).model] } } });
  });
  return calls;
}

it("本人知道的把握达到场景门槛才略过推送，原题、说明和本人原话逐字保留", async () => {
  for (const [probability, known] of [[0.8, true], [0.79, false], [0.1, false]] as const) {
    const calls = fake({ first: probability });
    expect(await ownerKnowsBackgroundNotification(app, n)).toBe(known);
    expect(calls).toEqual([request("first")]);
  }
  app.config.ai.decision.thresholds!["notify-known"] = 0.9;
  const calls = fake({ first: 0.85 });
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(false);
  expect(calls).toEqual([request("first")]);
});

it("加的题能让某类通知一定不推，没有本人说过的话时也问；没加题时没有依据就不问", async () => {
  await run(app.db, "delete from lark_messages");
  const ask = (extra: number) => setDecisionFetchForTests(async (_url, init) => Response.json({ answers: Object.fromEntries(
    Object.keys(JSON.parse(String(init!.body)).questions).map(id => [id, { type: "noul", noul: id === "others" ? extra : 0.1 }])) }));
  ask(0.95);
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(false);
  expect(await all(app.db, "select id from decisions")).toEqual([]);
  await saveDecisionPlan({ app, userId: "owner", spaces: null }, { task: "notify-known", scope: "global", reason: "别人负责的不用推",
    add: [{ id: "others", instructions: "是不是在说别人负责的需求有了进展？", pick: "yes" }] }, "user");
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(true);
  ask(0.5);
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(false);
});

it("拒答、请求失败和冷却继续抛给推送入口，未配置时直接放行", async () => {
  setDecisionFetchForTests(async () => Response.json({ answers: { q: { type: "refusal" } } }));
  await expect(ownerKnowsBackgroundNotification(app, n)).rejects.toThrow("决策模型拒绝回答这个问题");
  setDecisionFetchForTests(async () => Response.json({}, { status: 500 }));
  await expect(ownerKnowsBackgroundNotification(app, n)).rejects.toThrow("决策模型返回 500：{}");
  setDecisionFetchForTests(async () => Response.json({}, { status: 429 }));
  await expect(ownerKnowsBackgroundNotification(app, n)).rejects.toThrow("决策模型返回 429：{}");
  app.config.ai.decision.tasks = { "notify-known": { onNoJudge: "skip" } };
  await markKeyPaused(app, "demo", "first", "daily");
  const calls = fake({});
  await expect(ownerKnowsBackgroundNotification(app, n)).rejects.toBeInstanceOf(DecisionCooling);
  app.config.ai.decision.provider = "";
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(false);
  expect(calls).toEqual([]);
  expect(await all(app.db, "select id from decisions")).toEqual([]);
});

it.each([false, true])("按通知编号记录，迁移前后的投票、报告和数据页一致（分级 %s）", async tiered => {
  const model = (model: string) => ({ provider: "demo", model });
  if (tiered) {
    app.config.ai.decision.routes = { "notify-known": ["tiny", "small"] };
    app.config.ai.decision.tiers = {
      tiny: { agree: "all", models: [model("first")], shadow: [model("shadow")] },
      small: { agree: "all", models: [model("next")] },
    };
  }
  async function sample(ask: () => Promise<boolean>) {
    const known = fake({ first: 0.9, shadow: 0.1 });
    expect(await ask()).toBe(true);
    expect(known).toEqual((tiered ? ["first", "shadow"] : ["first"]).map(request));
    const unsure = fake({ first: 0.79, shadow: 0.9, next: 0.72 });
    expect(await ask()).toBe(false);
    expect(unsure).toEqual((tiered ? ["first", "shadow", "next"] : ["first"]).map(request));
    expect(await labelDecisions(app)).toBe(0);
    const votes = await all(app.db, `select "by",question,material,choice,taken,threshold,probabilities,task,stop_choice,tier,shadow,adopted
      from decisions where scene='notify-known' and ref=? order by tier,shadow,choice,probabilities`, n.id);
    expect(votes).toHaveLength(tiered ? 5 : 2);
    const { scenes, models } = await decisionReport(app);
    const scene = scenes.find(s => s.scene === "notify-known");
    expect(scene).toMatchObject({ records: 2, risky: 1, lowered: 1, labelled: 0 });
    if (tiered) expect(models).toContainEqual(expect.objectContaining({ shadow: true, answers: 2, agreement: 0 }));
    clearInsightsCache(app);
    const { sections } = await insights(app, "owner", {}, { sections: ["sends"] });
    const metrics = Object.fromEntries(sections.flatMap(s => s.metrics.map(m => [m.key, m.value])));
    expect(await one(app.db, "select sum(sends) n from model_sends where task='notify-known' and lane='P1'")).toEqual({ n: votes.length });
    return { votes, scene, models, metrics };
  }
  const before = await sample(async () => {
    const r = await decideScene(app, "notify-known", state(), { type: "yesno", instructions },
      { ref: n.id, timeoutMs: 5000, signal: AbortSignal.timeout(5000) });
    return r?.taken === "yes";
  });
  await run(app.db, "delete from decisions");
  await run(app.db, "delete from model_sends");
  expect(await sample(() => ownerKnowsBackgroundNotification(app, n))).toEqual(before);
});

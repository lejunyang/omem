import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { upsertItem } from "../../../src/context/items/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { markKeyPaused } from "../../../src/kernel/agent/backends/capacity.ts";
import { decideScene, decisionReport, labelDecisions } from "../../../src/kernel/asks/decision-log.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { clearInsightsCache, insights } from "../../../src/loops/insights/insights.ts";
import { heartbeatGate, keepSkipped, sweepDue, swept } from "../../../src/loops/supervise/heartbeat-gate.ts";
import { testApp, testHome } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "typesafe" }],
    decision: { provider: "demo", model: "first" },
  } }));
  setKey(app.home, "demo", "test-key");
});
afterEach(() => {
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

// 迁移前的 System One 请求。固定字段顺序、选项、聊天末尾和文档开头各 160 字。
const instructions =
  "这是定期巡检前的预筛。材料里有本人关注或在等的事项，和上次巡检以来新增或变化的材料（标题和一小段内容；聊天给的是最新的一段）。判断这些新材料里有没有值得助手读一遍的：对方回复了本人在等的事、关注的项目有新进展或新阻塞、有人点名本人或给本人派了事、截止时间变了、和某个事项说的是同一件事。有任何一份可能是，就选“要看”。新材料都和这些事项无关（别的群的闲聊、系统通知、无关的文档），或者说的是本人此刻就在场、已经知道的事，选“不用看”。精读已读且什么都没留下的材料，除非它关系到列出的事项，否则不用看。拿不准选“要看”。";
const extra = { 本人对以往巡检提醒的反应: "上次已处理" };
const state = {
  关注和等待中的事项: "- [等待] 等确认（等 小林）",
  上次巡检以来的新材料: `- personal「项目 A」(chat)，事项「等确认」的来源：…${"甲".repeat(160)}\n  精读：还没读到\n- personal「安排」(doc)：${"乙".repeat(160)}\n  精读：还没读到`,
  这段时间已经发给本人的通知: "- 提醒小王",
  ...extra,
};
const body = (model: string) => JSON.stringify({
  model, state, questions: { q: { type: "noul", instructions, criteria: { true: "要看", false: "不用看" } } },
});

async function batch() {
  const fresh = await seqMap([
    { kind: "doc", uri: "doc:plan", title: "安排", text: "乙".repeat(160) + "尾" },
    { kind: "chat", uri: "lark:oc_a", title: "项目 A", text: "头" + "甲".repeat(160) },
  ] as const, async s => ({ id: (await upsertSource(app, { ...s, spaceId: "personal" })).id, space_id: "personal", title: s.title, kind: s.kind, uri: s.uri }));
  const waiting = await upsertItem(app, undefined, {
    spaceId: "personal", title: "等确认", kind: "waiting", waitingOn: "小林", sourceRefs: [`src:${fresh[1].id}#L1-L1`],
  }, "user");
  return { fresh, judge: (ref?: string) => heartbeatGate(app, [waiting], fresh, [{ title: "提醒小王" }], undefined, extra, ref) };
}

function fake(answers: Record<string, number>) {
  const requests: string[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const raw = String(init!.body);
    requests.push(raw);
    return Response.json({ answers: { q: { type: "noul", noul: answers[JSON.parse(raw).model] } } });
  });
  return requests;
}

it("内置题沿用原始请求、结论和原因，门槛跟随巡检场景", async () => {
  const { judge } = await batch();
  for (const [probability, look, why] of [
    [0.9, true, "预筛：决策模型（demo · first）：要看 0.90"],
    [0.4, false, "预筛：新材料和关注、等待的事项无关（决策模型（demo · first）：不用看 0.60）"],
    [0.41, true, "预筛：决策模型（demo · first）：不用看 0.59，把握不到 0.6，按要看处理"],
  ] as const) {
    const requests = fake({ first: probability });
    expect(await judge()).toEqual({ look, why });
    expect(requests).toEqual([body("first")]);
  }
  app.config.ai.decision.thresholds!.heartbeat = 0.8;
  const requests = fake({ first: 0.3 });
  expect(await judge()).toEqual({ look: true, why: "预筛：决策模型（demo · first）：不用看 0.70，把握不到 0.8，按要看处理" });
  expect(requests).toEqual([body("first")]);
});

it("拒答、请求失败、限流和模型未配置时的原因逐字保留", async () => {
  const { judge } = await batch();
  setDecisionFetchForTests(async () => Response.json({ answers: { q: { type: "refusal" } } }));
  expect(await judge()).toEqual({ look: true, why: "预筛没成（决策模型拒绝回答这个问题），直接交给助手" });
  setDecisionFetchForTests(async () => new Response("{}", { status: 500 }));
  expect(await judge()).toEqual({ look: true, why: "预筛没成（决策模型返回 500：{}），直接交给助手" });
  setDecisionFetchForTests(async () => Response.json({}, { status: 429 }));
  expect(await judge()).toEqual({ look: true, why: "预筛没成（决策模型返回 429：{}），直接交给助手" });
  app.config.ai.decision.provider = "";
  expect(await judge()).toEqual({ look: true, why: "" });
  expect(await all(app.db, "select id from decisions")).toEqual([]);
});

it("冷却时只对定时巡检的普通材料应用 heartbeat:heartbeat 的处置", async () => {
  const { fresh, judge } = await batch();
  const requests = fake({});
  await markKeyPaused(app, "demo", "first", "daily");
  const tick = () => heartbeatGate(app, [], [fresh[0]], [], undefined, {}, undefined, { schedule: "heartbeat", active: [] });
  const pass = { look: true, why: "预筛限流；这批材料照常交给助手" };
  expect(await judge()).toEqual(pass);
  expect(await tick()).toEqual({ look: false, why: "决策模型仍在限流；这批普通材料未判，留到补看，不启动助手" });
  app.config.ai.decision.tasks = { "heartbeat:heartbeat": { onNoJudge: "skip" } };
  expect(await tick()).toEqual({ look: false, skip: true, why: "决策模型仍在限流，跳过这批普通材料" });
  app.config.ai.decision.tasks["heartbeat:heartbeat"].onNoJudge = "run";
  expect(await tick()).toEqual(pass);
  expect(requests).toEqual([]);
});

it.each([false, true])("迁移前后的补看标注、决策报告和数据页一致（分级 %s）", async tiered => {
  const { judge, fresh } = await batch();
  const sources = fresh.map(s => s.id);
  const model = (model: string) => ({ provider: "demo", model });
  if (tiered) {
    app.config.ai.decision.routes = { heartbeat: ["tiny", "small"] };
    app.config.ai.decision.tiers = {
      tiny: { agree: "all", models: [model("first")], shadow: [model("shadow")] },
      small: { agree: "all", models: [model("next")] },
    };
  }
  const at = new Date().toISOString();
  for (const id of ["skip", "look", "sweep"]) {
    await run(app.db, `insert into runs(id,kind,status,created_at,finished_at,user_id,space_id,trigger)
      values(?,'heartbeat','done',?,?,'owner','personal',?)`, id, at, at, JSON.stringify({ via: "schedule" }));
    if (id !== "skip") await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,1,?,'prompt','{}')", id, at);
  }
  await run(app.db, "insert into notifications(id,at,title,user_id,context) values('update',?,'提醒','owner',?)",
    at, JSON.stringify({ runId: "sweep", sourceRefs: [`src:${sources[0]}#L1-L1`] }));

  async function sample(ask: (ref: string) => Promise<boolean>) {
    const skipped = fake({ first: 0.1, shadow: 0.9 });
    expect(await ask("skip")).toBe(false);
    expect(skipped).toEqual((tiered ? ["first", "shadow"] : ["first"]).map(body));
    await keepSkipped(app, fresh, at);
    const looked = fake({ first: 0.8, shadow: 0.1, next: 0.9 });
    expect(await ask("look")).toBe(true);
    expect(looked).toEqual((tiered ? ["first", "shadow", "next"] : ["first"]).map(body));
    await swept(app, await sweepDue(app, true), "sweep");
    expect(await labelDecisions(app)).toBe(2);
    expect(await all(app.db, "select ref,sources,taken,label from decisions where adopted=1 order by ref")).toEqual([
      { ref: "look", sources: JSON.stringify(sources), taken: "yes", label: "unneeded" },
      { ref: "skip", sources: JSON.stringify(sources), taken: "no", label: "needed" },
    ]);
    const { scenes, models } = await decisionReport(app);
    const scene = scenes.find(s => s.scene === "heartbeat");
    expect(scene).toMatchObject({ records: 2, risky: 1, misses: 1, wasted: 1 });
    if (tiered) expect(models).toContainEqual(expect.objectContaining({ shadow: true, answers: 2, agreement: 0 }));
    clearInsightsCache(app);
    const { sections } = await insights(app, "owner", {}, { sections: ["sends", "yield"] });
    const metrics = Object.fromEntries(sections.flatMap(s => s.metrics.map(m => [m.key, m.value])));
    expect(metrics).toMatchObject({
      "yield:heartbeat:runs": 3, "yield:heartbeat:materialAgent": 2, "yield:heartbeat:notifications": 1,
      "sends:heartbeat:wasted": 1,
    });
    const sends = await one(app.db, "select sum(sends) n from model_sends where task='heartbeat' and lane='P2'");
    expect(sends).toEqual({ n: tiered ? 5 : 2 });
    return { scene, models, metrics };
  }

  const before = await sample(async ref => {
    const r = await decideScene(app, "heartbeat", state,
      { type: "yesno", instructions, yes: "要看", no: "不用看" }, { ref, sources });
    return r!.taken === "yes";
  });
  await run(app.db, "delete from decisions");
  await run(app.db, "delete from decision_sweeps");
  await run(app.db, "delete from model_sends");
  expect(await sample(async ref => (await judge(ref)).look)).toEqual(before);
});

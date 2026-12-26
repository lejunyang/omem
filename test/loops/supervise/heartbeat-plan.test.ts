import { afterEach, beforeEach, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { all, one } from "../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { decisionReport, recordDecision } from "../../../src/kernel/asks/decision-log.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { previewDecisionPlan, saveDecisionPlan } from "../../../src/kernel/asks/plans/manage.ts";
import { heartbeatGate, type Fresh } from "../../../src/loops/supervise/heartbeat-gate.ts";
import { testApp, testHome } from "../../helpers.ts";

const task = "heartbeat-precheck", path = "/api/ai/decision/plans";
const global = { task, scope: "global" as const };
const today = { id: "today", instructions: "新材料里有没有需要我今天处理的事？" };
const add = { ...global, add: [today], reason: "关注今天的安排" };
let app: Awaited<ReturnType<typeof testApp>>;
const requests: { names: string[]; data: Record<string, string> }[] = [];
let positive: string[];

beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "openai" }], decision: { provider: "demo", model: "demo" },
  } }));
  setKey(app.home, "demo", "test-key");
  requests.length = 0;
  positive = ["today"];
  setDecisionFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    const names = body.questions.map((q: { name: string }) => q.name) as string[];
    requests.push({ names, data: body.input[0].content[0].data });
    return Response.json({ answers: names.map(name => ({ name, type: "predicate", probability: positive.includes(name) ? 0.9 : 0.1 })) });
  });
});
afterEach(() => {
  setDecisionFetchForTests(null);
  app.db.close();
});

const editor = (userId: string) => ({ app, userId, spaces: null });
const patrol = async (userId: string) => (await createRun(app, { userId, kind: "heartbeat", spaceId: personalSpaceId(userId), title: "巡检" })).id;
async function source(userId: string, uri: string, kind: "chat" | "doc" = "chat"): Promise<Fresh> {
  const spaceId = personalSpaceId(userId);
  const s = await upsertSource(app, { spaceId, kind, uri, title: "项目 A", text: "周五前确认验收" });
  return { id: s.id, kind, uri, title: "项目 A", space_id: spaceId };
}
const judge = (ref: string, fresh: Fresh[]) =>
  heartbeatGate(app, [], fresh, [{ title: "已通知小王" }], undefined, { 反应: "已读", 近况: "在跟进" }, ref);

it("四个方案接口共用巡检门槛，新增题一起问，记录页逐题过滤，整批只统计一轮", async () => {
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    app.config.ai.decision.thresholds!.heartbeat = 0.75;
    const read = () => server.inject({ url: path + "?task=" + task });
    expect((await read()).json().plan).toMatchObject({
      task, questions: [{ id: "related", yes: "要看", no: "不用看" }], combine: { mode: "any", threshold: 0.75 },
      context: { items: null, preview: 160, sent: null, extra: null },
    });
    const saved = await server.inject({ method: "PUT", url: path, payload: { ...add, context: { preview: 2, sent: 3, extra: 2 } } });
    expect(saved.json().plan.questions.map((q: { id: string }) => q.id)).toEqual(["related", "today"]);
    const ref = await patrol("owner"), fresh = [await source("owner", "lark:oc_a")];
    expect((await judge(ref, fresh)).look).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0].names).toEqual(["related", "today"]);
    expect(requests[0].data).toEqual({
      关注和等待中的事项: "", 上次巡检以来的新材料: "- personal「项目 A」(chat)：…验收\n  精读：还没读到",
      这段时间已经发给本人的通知: "- 已", 反应: "已读",
    });
    const records = async (filter = "") => (await server.inject({ url: "/api/ai/decision/records?task=" + task + filter })).json().records;
    const rows = await records();
    expect(rows).toHaveLength(2);
    expect(rows[0].group_id).toBeTruthy();
    expect(rows[0].group_id).toBe(rows[1].group_id);
    expect(await records("&scene=today")).toMatchObject([{ task, questionId: "today", choice: "yes", adopted: true, runId: ref }]);
    expect(await records("&scene=related")).toMatchObject([{ task, questionId: "related", choice: "no", taken: "yes", threshold: 0.75 }]);
    const report = await decisionReport(app);
    expect(report.tasks).toContainEqual({ id: task, label: "要不要起一次巡检" });
    expect(report.scenes.find(s => s.scene === "heartbeat")).toMatchObject({ records: 1, risky: 0 });
    const preview = await server.inject({ method: "POST", url: path + "/replay", payload: { ...global, disable: ["today"] } });
    expect(preview.json()).toMatchObject({ recomputed: 1, less: 1, more: 0 });
    expect(requests).toHaveLength(1);
    positive = [];
    expect((await judge(await patrol("owner"), fresh)).look).toBe(false);
    const reverted = await server.inject({ method: "POST", url: path + "/revert", payload: { ...global, reason: "恢复" } });
    expect(reverted.json().plan.questions).toHaveLength(1);
    expect((await read()).json().history[0].state).toBe("reverted");
  } finally {
    await server.close();
  }
});

it("成员只能停用未锁题，个人题跟随运行所属人，停用和恢复保留题号", async () => {
  const member = (await createUser(app, { id: "lin", name: "小林" })).id;
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, member) };
  const mine = (patch: object) => server.inject({ method: "PUT", url: path, headers, payload: { task, scope: "mine", reason: "跟进评审", ...patch } });
  try {
    await saveDecisionPlan(editor("owner"), { ...add, locked: ["related"] }, "user");
    expect((await mine({ disable: ["related"] })).statusCode).toBe(403);
    const review = { id: "review", instructions: "有评审吗？" };
    const saved = (await mine({ add: [review], disable: ["today"] })).json();
    expect(saved.disabled).toMatchObject([{ id: "today", canEnable: true }]);
    expect((await judge(await patrol(member), [await source(member, "lark:oc_a")])).look).toBe(false);
    expect(requests[0].data["上次巡检以来的新材料"]).toContain("周五前确认验收");
    expect((await judge(await patrol("owner"), [await source("owner", "lark:oc_a")])).look).toBe(true);
    expect(requests.map(r => r.names)).toEqual([["related", "review"], ["related", "today"]]);
    const restored = (await mine({ enable: ["today"] })).json();
    expect(restored.replay).toMatchObject({ recomputed: 0, unavailable: 1 });
    expect(requests).toHaveLength(2);
    expect(restored.plan.questions.map((q: { id: string }) => q.id)).toEqual(["related", "today", "review"]);
  } finally {
    await server.close();
  }
});

it("同一会话才套用会话层，混入其他会话或文档都排除，按会话回放也一样", async () => {
  const a = await source("owner", "lark:oc_a"), b = await source("owner", "lark:oc_b"), doc = await source("owner", "doc:project", "doc");
  const chat = { ...add, scope: "chat" as const, chat: a.id };
  await saveDecisionPlan(editor("owner"), chat, "user");
  for (const fresh of [[a], [a, b], [doc, a], [b]]) await judge(await patrol("owner"), fresh);
  expect(requests.map(r => r.names)).toEqual([["related", "today"], ["q"], ["q"], ["q"]]);
  const replay = await previewDecisionPlan(editor("owner"), { task, scope: "chat", chat: "oc_a", disable: ["today"] });
  expect(replay).toMatchObject({ recomputed: 1, less: 1, unavailable: 0 });
  expect(await previewDecisionPlan(editor("owner"), { ...global, combine: { threshold: 0.7 } }))
    .toMatchObject({ recomputed: 4, less: 0, more: 0 });
  expect(requests).toHaveLength(4);
});

it("停用内置题后保留新题的 id，按组回放和记录详情都能读到", async () => {
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const caller = editor("owner");
    await saveDecisionPlan(caller, { ...add, disable: ["related"] }, "user");
    const ref = await patrol("owner"), doc = await source("owner", "doc:project", "doc");
    positive = [];
    expect((await judge(ref, [doc])).look).toBe(false);
    expect(requests[0].names).toEqual(["today"]);
    const list = await server.inject({ url: "/api/ai/decision/records?task=" + task + "&scene=today" });
    const [row] = list.json().records;
    expect(row).toMatchObject({ task, questionId: "today", choice: "no", runId: ref });
    const detail = await server.inject({ url: "/api/ai/decision/records/" + row.id });
    expect(detail.json()).toMatchObject({ questionId: "today", material: requests[0].data });
    expect(await previewDecisionPlan(caller, { ...global, enable: ["related"] }))
      .toMatchObject({ recomputed: 0, unavailable: 1 });
    expect(requests).toHaveLength(1);
  } finally {
    await server.close();
  }
});

it("分级按修改后的门槛升级，独立置信度不改变原场景的概率口径，回放与当时相同", async () => {
  app.config.ai.providers[0].kind = "typesafe";
  const tier = (model: string) => ({ agree: "all" as const, models: [{ provider: "demo", model }] });
  app.config.ai.decision.tiers = { tiny: tier("first"), small: tier("next") };
  app.config.ai.decision.routes = { [task]: ["tiny", "small"] };
  const caller = editor("owner");
  await saveDecisionPlan(caller, { ...add, combine: { threshold: 0.8 } }, "user");
  const asked: string[][] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    const names = Object.keys(body.questions);
    asked.push(names);
    return Response.json({ answers: Object.fromEntries(names.map(name => {
      const no = name === "today" && body.model === "first" ? 0.7 : 0.9;
      return [name, { type: "choice", choice: "no", probabilities: { yes: 1 - no, no }, confidence: 0.4 }];
    })) });
  });
  const ref = await patrol("owner");
  expect((await judge(ref, [await source("owner", "lark:oc_a")])).look).toBe(false);
  expect(await previewDecisionPlan(caller, global)).toMatchObject({ recomputed: 1, more: 0, less: 0 });
  expect(asked).toEqual([["related", "today"], ["today"]]);
  expect(await one(app.db, "select count(distinct group_id) groups_count,count(*) votes,sum(adopted) adopted from decisions where ref=?", ref))
    .toEqual({ groups_count: 1, votes: 3, adopted: 2 });
});

it("旧单题按记录分组，分级只认采用票。新增题最多补问 30 组，单独记在巡检回放名下", async () => {
  const ref = await patrol("owner"), chat = await source("owner", "lark:oc_a");
  const q = { type: "yesno" as const, instructions: "值得看吗？", yes: "要看", no: "不用看" };
  const answer = { choice: "no", probabilities: { yes: 0.1, no: 0.9 }, by: "旧模型", confidence: null };
  const opts = { ref, sources: [chat.id] };
  for (let i = 0; i < 30; i++) await recordDecision(app, "heartbeat", q, JSON.stringify({ 批次: String(i) }), answer, opts);
  const vote = { task: "heartbeat", name: "q", group: "dg-old", at: new Date().toISOString(), threshold: 0.6, tier: 1, shadow: false, adopted: true };
  await recordDecision(app, "heartbeat", q, "{}", answer, opts, undefined, vote);
  await recordDecision(app, "heartbeat", q, "{}", { ...answer, choice: "yes" }, opts, undefined, { ...vote, shadow: true, adopted: false });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const list = await server.inject({ url: "/api/ai/decision/records?task=" + task + "&scene=related&limit=50" });
    const rows = list.json().records;
    expect(rows).toHaveLength(32);
    expect(rows).toContainEqual(expect.objectContaining({ task, questionId: "related", group_id: null, runId: ref }));
    expect(rows).toContainEqual(expect.objectContaining({ task, questionId: "related", group_id: vote.group, shadow: true }));
  } finally {
    await server.close();
  }
  const member = (await createUser(app, { id: "lin", name: "小林" })).id;
  await recordDecision(app, "heartbeat", q, "{}", answer, { ...opts, ref: await patrol(member) });
  const caller = editor("owner");
  expect(await previewDecisionPlan(caller, { task, scope: "chat", chat: chat.id, combine: { threshold: 0.95 } }))
    .toMatchObject({ recomputed: 31, more: 31, unavailable: 0 });
  expect(requests).toHaveLength(0);
  expect(await previewDecisionPlan(caller, { ...global, add: [today] })).toMatchObject({ recomputed: 30, more: 30, unavailable: 1 });
  expect(requests.map(r => r.names)).toEqual(Array.from({ length: 30 }, () => ["today"]));
  expect(await all(app.db, "select task,lane,sends from model_sends")).toEqual([{ task: task + "-replay", lane: "P3", sends: 30 }]);
  expect(await one(app.db, "select count(*) n from decisions")).toEqual({ n: 33 });
});

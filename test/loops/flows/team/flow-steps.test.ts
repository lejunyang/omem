import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { itemEvents } from "../../../../src/context/items/store.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { all } from "../../../../src/core/db.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { readFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { flowView, ownerAction, startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage, itemFlow } from "../../../../src/loops/flows/store.ts";
import { close, team, yaml } from "./team-fixture.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let t: Awaited<ReturnType<typeof team>>;
beforeEach(async () => { t = await team(); });
afterEach(() => close(t));

const stages = [
  { id: "code", name: "开发", by: "owner", done: "confirm" },
  { id: "test", name: "测试", by: { person: "wang" }, gate: "confirm" },
  { id: "sec", name: "安全评审", by: { person: "lead" }, gate: { person: "lead" }, fixed: true },
  { id: "release", name: "上线", by: "wait" },
];
async function begin(list: object[] = stages) {
  await saveFlow(t.app, yaml("flow", list), "owner");
  const id = await t.item();
  await startFlow(t.app, id, "flow", { actor: "owner", userId: "lin" });
  return id;
}
const step = (user: string, id: string, body: object) => t.call(user, "POST", `/items/${id}/flow/steps`, body);
const names = async (id: string) => (await itemFlow(t.app, id))!.definition.stages.map((s) => s.name);
const stage = async (id: string, name: string) => (await itemFlow(t.app, id))!.definition.stages.find((s) => s.name === name)!;

it("事项主人加一段、去掉一段、换人、改关卡，只改这一件，页面标出和模板不同的地方", async () => {
  const id = await begin();
  expect((await step("lin", id, { op: "add", name: "文案校对", note: "对一遍错别字", by: { person: "wang" }, after: "code" })).statusCode).toBe(200);
  const added = await stage(id, "文案校对");
  expect(await names(id)).toEqual(["开发", "文案校对", "测试", "安全评审", "上线"]);
  expect([added.needs, (await stage(id, "测试")).needs]).toEqual([["code"], [added.id]]);
  expect((await step("lin", id, { op: "remove", stage: "release" })).statusCode).toBe(200);
  expect((await step("lin", id, { op: "by", stage: "test", by: { person: "item-owner" } })).statusCode).toBe(200);
  const view = (await step("lin", id, { op: "gate", stage: "test", gate: "auto" })).json();
  expect(await names(id)).toEqual(["开发", "文案校对", "测试", "安全评审"]);
  expect(view.steps.changed).toEqual([
    { id: added.id, added: true, by: null, gate: null },
    { id: "test", added: false, by: "小王来做", gate: "开始前先问事项主人" },
  ]);
  expect(view.steps.removed).toMatchObject([{ id: "release", name: "上线", by: "小林" }]);
  expect((await readFlow(t.app, "flow")).stages.map((s) => s.name)).toEqual(["开发", "测试", "安全评审", "上线"]);
  // 复盘按这份逐条的记录统计。
  expect((await itemFlow(t.app, id))!.changes!.edits.map((e) => [e.op, e.name, e.by])).toEqual([["add", "文案校对", "lin"], ["remove", "上线", "lin"], ["by", "测试", "lin"], ["gate", "测试", "lin"]]);
  // 改回原样就不算不同了。
  await step("lin", id, { op: "gate", stage: "test", gate: "confirm" });
  await step("lin", id, { op: "remove", stage: added.id });
  expect((await flowView(t.app, id)).steps!.changed).toEqual([{ id: "test", added: false, by: "小王来做", gate: null }]);
  // 按改过的走：加的去掉以后，开发做完就轮到测试的关卡，再到小林自己。
  await ownerAction(t.app, id, "code", "done", "写完了", "lin");
  expect((await getStage(t.app, id, "test")).state).toBe("gated");
  await ownerAction(t.app, id, "test", "confirm", "", "lin");
  expect(await getStage(t.app, id, "test")).toMatchObject({ state: "doing", assignee: "lin" });
});

it("别人改不了；标了 fixed 的只有空间管理者能去掉、能改关卡", async () => {
  const id = await begin();
  for (const user of ["wang", "lead"]) expect((await step(user, id, { op: "remove", stage: "test" })).statusCode).toBe(403);
  expect((await step("boss", id, { op: "remove", stage: "test" })).statusCode).toBe(404);
  const refused = await step("lin", id, { op: "remove", stage: "sec" });
  expect([refused.statusCode, refused.json().error ?? refused.json().message]).toEqual([403, expect.stringContaining("只有空间的管理者能去掉")]);
  expect((await step("lin", id, { op: "gate", stage: "sec", gate: "auto" })).statusCode).toBe(403);
  const may = async (user: string) => (await t.call(user, "GET", `/items/${id}/flow`)).json().stages.map((s: { id: string; may: Record<string, boolean> }) => `${s.id}:${Object.keys(s.may).filter((k) => s.may[k]).join(",")}`);
  expect(await may("lin")).toEqual(["code:by", "test:remove,by,gate", "sec:by", "release:remove,by,gate"]);
  expect(await may("lead")).toEqual(["code:", "test:", "sec:remove,gate", "release:"]);
  expect((await step("lead", id, { op: "remove", stage: "sec" })).statusCode).toBe(200);
  expect(await names(id)).toEqual(["开发", "测试", "上线"]);
  expect((await itemEvents(t.app, id)).some((e) => e.text === "小周在这件事上去掉了「安全评审」")).toBe(true);
});

it("做完的去不掉也换不了人，只能重开；开始了的去不掉", async () => {
  const id = await begin();
  expect((await step("lin", id, { op: "remove", stage: "code" })).json()).toMatchObject({ error: expect.stringContaining("已经开始了") });
  await ownerAction(t.app, id, "code", "done", "写完了", "lin");
  for (const body of [{ op: "remove", stage: "code" }, { op: "by", stage: "code", by: { person: "wang" } }]) {
    const r = await step("lin", id, body);
    expect([r.statusCode, r.json().error]).toEqual([409, expect.stringContaining("重开")]);
  }
  await ownerAction(t.app, id, "code", "reopen", "漏了一处", "lin");
  // 重开过的算开始过，还是去不掉。
  expect((await step("lin", id, { op: "remove", stage: "code" })).statusCode).toBe(409);
});

it("已经轮到的一段换人：收回原来的卡交给新的人，不再问一次要不要开始", async () => {
  const id = await begin();
  await ownerAction(t.app, id, "code", "done", "写完了", "lin");
  await ownerAction(t.app, id, "test", "confirm", "", "lin");
  const old = await getStage(t.app, id, "test");
  expect([old.assignee, (await getAsk(t.app, old.askId!)).userId]).toEqual(["wang", "wang"]);
  await step("lin", id, { op: "by", stage: "test", by: { person: "lead" } });
  const now = await getStage(t.app, id, "test");
  expect(now).toMatchObject({ state: "doing", assignee: "lead" });
  expect((await getAsk(t.app, now.askId!)).userId).toBe("lead");
  expect((await getAsk(t.app, old.askId!)).status).toBe("cancelled");
  // 等人点头开始的一段改了关卡，原来的卡收回，按新的问。
  await ownerAction(t.app, id, "test", "done", "测完了", "lead");
  const gate = (await getStage(t.app, id, "sec")).askId!;
  expect((await getAsk(t.app, gate)).userId).toBe("lead");
  await step("lead", id, { op: "gate", stage: "sec", gate: "auto" });
  expect((await getStage(t.app, id, "sec")).state).toBe("doing");
  expect((await getAsk(t.app, gate)).status).toBe("cancelled");
});

it("助手提出，主人点头才改；做不了的当场说", async () => {
  const id = await begin();
  const ctx = { app: t.app, userId: "lin", runId: null, role: "assistant" as const, actor: "agent" as const, spaceId: "team", spaces: null, tools: null };
  t.app.config.approvals.waitSeconds = 0;
  expect((await callTool(ctx, "change_flow_steps", { item: id, change: { op: "remove", stage: "sec" } })).text).toContain("只有空间的管理者能去掉");
  expect((await callTool(ctx, "change_flow_steps", { item: id, change: { op: "add", name: "跑作业", by: { runner: "stagekit:job" }, after: "code" } })).text).toContain("实例主人批准");
  const said = await callTool(ctx, "change_flow_steps", { item: id, change: { op: "by", stage: "test", by: { person: "小周" } } });
  const askId = /ask\w+/.exec(said.text)![0];
  expect(await getAsk(t.app, askId)).toMatchObject({ userId: "lin", status: "pending", question: expect.stringContaining("「测试」换人：现在小王来做，换成小周来做") });
  expect((await stage(id, "测试")).by).toEqual({ person: "wang" });
  await answerAsk(t.app, askId, { approved: true, by: "lin" });
  await vi.waitFor(async () => expect((await stage(id, "测试")).by).toEqual({ person: "小周" }));
});

it("改过步骤以后还能改这一段的预算，换级别也不丢", async () => {
  const id = await begin([{ id: "make", name: "整理", by: { run: {} }, budget: { minutes: 30 }, gate: "confirm" }, { id: "gray", name: "灰度", by: "wait", tiers: ["project"] }]);
  await t.call("lin", "POST", `/items/${id}/flow/stages/make/budget`, { budget: { minutes: 90 } });
  expect((await itemFlow(t.app, id))!.changes!.stages[0].budget).toEqual({ minutes: 90 });
  expect((await t.call("lin", "PUT", `/tracking/items/${id}/tier`, { tier: "project" })).statusCode).toBe(200);
  await vi.waitFor(async () => expect(await names(id)).toEqual(["整理", "灰度"]));
  expect((await stage(id, "整理")).budget).toEqual({ minutes: 90 });
  // 换成人来做，时限这些只对运行有用的不跟过去。
  await step("lin", id, { op: "by", stage: "make", by: "owner" });
  expect(await stage(id, "整理")).not.toHaveProperty("budget");
});

it("承担人写角色：没开始的跟着设置换，已经轮到的不动并提示；没设的算事项主人的", async () => {
  await saveTracking(t.app, "team", "lead", { roles: [{ id: "qa", label: "测试负责人", who: "wang" }] });
  const id = await begin([{ id: "a", name: "提测", by: { role: "qa" } }, { id: "b", name: "回归", by: { role: "qa" }, gate: { role: "pm" } }]);
  expect(await getStage(t.app, id, "a")).toMatchObject({ state: "doing", assignee: "wang" });
  const before = (await flowView(t.app, id)).stages;
  expect(before[0].carrier.label).toBe("测试负责人（小王）");
  expect(before[1].personGate!.name).toBe("pm（还没设人，算事项主人）");

  const put = (await t.call("lead", "PUT", "/tracking/team", { roles: [{ id: "qa", label: "测试负责人", who: "lead" }] })).json();
  expect(put.changes[0]).toMatchObject({ before: { roles: [{ who: "wang" }] }, after: { roles: [{ who: "lead" }] } });
  const now = (await flowView(t.app, id)).stages;
  expect([now[0].assignee!.id, now[0].roleNow, now[1].roleNow]).toEqual(["wang", "小周", null]);
  await ownerAction(t.app, id, "a", "done", "", "wang");
  // pm 没设人：开始前问事项主人自己。
  expect(await getStage(t.app, id, "b")).toMatchObject({ state: "gated", assignee: "lin", waitingOn: "owner" });
  await ownerAction(t.app, id, "b", "confirm", "", "lin");
  expect(await getStage(t.app, id, "b")).toMatchObject({ state: "doing", assignee: "lead" });

  expect((await t.call("lead", "PUT", "/tracking/team", { roles: [{ id: "qa", label: "x", who: "nobody" }] })).statusCode).toBe(400);
  const hints = (await t.call("lead", "POST", "/flows/validate", { yaml: yaml("ours", [{ id: "a", name: "验收", by: { role: "pm" } }], { space: "team" }) })).json();
  expect(hints).toMatchObject({ ok: true, hints: ["「验收」写的角色 pm，「项目 A」的团队跟踪设置里没有设人：轮到时算事项主人的"] });
  expect(hints.stages[0].carrier).toBe("pm（还没设人，算事项主人）来做");
});

it("角色按星期轮：那天是谁就是谁，仓库空间用它上面团队的", async () => {
  const { roleHolder } = await import("../../../../src/context/items/tracking/roles.ts");
  t.app.config.timezone = "Asia/Shanghai";
  await saveTracking(t.app, "team", "lead", { roles: [{ id: "oncall", label: "值班", who: { mon: "wang", tue: "lead" } }] });
  // 2026-12-21 是周一；世界时晚上八点在上海已经是周二。
  expect((await roleHolder(t.app, "team-web", "oncall", new Date("2026-12-21T04:00:00Z"))).userId).toBe("wang");
  expect((await roleHolder(t.app, "team-web", "oncall", new Date("2026-12-21T20:00:00Z"))).userId).toBe("lead");
  expect(await roleHolder(t.app, "team-web", "oncall", new Date("2026-12-23T04:00:00Z"))).toEqual({ label: "值班", userId: null });
  expect(await all(t.app.db, "select 1 from audit_events where action='tracking.settings'")).toHaveLength(1);
});

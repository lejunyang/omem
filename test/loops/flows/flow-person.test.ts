import { rmSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { requireItem } from "../../../src/context/items/access.ts";
import { pendingView } from "../../../src/context/items/pending.ts";
import { describeStage, parseFlow, parseFlowForSave, saveFlow } from "../../../src/loops/flows/definitions.ts";
import { flowStageCards, flowView, ownerAction, recordStage, reportStage, startFlow, stopFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, stageLog } from "../../../src/loops/flows/store.ts";
import { personLabel, personStagesFor } from "../../../src/loops/flows/people.ts";
import { flowBoard } from "../../../src/loops/flows/http.ts";
import { startServer } from "../../../src/app/http/server.ts";

/**
 * Flow stages handed to a named person (docs/v2/context/team-work.md 5.2, docs/v2/loops/flows.md “谁来承担”):
 * `by: { person }` waits on them, `gate: { person }` is theirs to let start; the item's owner and 本人
 * can still act for them, and the record says who did.
 */
const apps: App[] = [];
const servers: FastifyInstance[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  await new Promise((resolve) => setImmediate(resolve));
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const owner = { actor: "owner", userId: "owner" };
function setup() {
  const app = testApp(); apps.push(app);
  createSpace(app, { id: "proj", name: "项目 A" });
  createSpace(app, { id: "other", name: "项目 B" });
  for (const [id, name] of [["xw", "小王"], ["xl", "小林"], ["xz", "小周"]] as const) createUser(app, { id, name });
  addMember(app, "proj", "xw", "editor");
  addMember(app, "proj", "xl", "editor");
  addMember(app, "other", "xz", "editor");
  // 小王 and 小林 may read other people's items in 项目 A (“看事项”); 小周 is not in it at all.
  for (const id of ["xw", "xl"]) run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space','proj','allow',?,'owner')", id, new Date().toISOString());
  const item = upsertItem(app, undefined, { title: "退款改造", detail: "按行退款", spaceId: "proj" }, "user");
  return { app, item, s: (id: string) => getStage(app, item.id, id) };
}
const flow = (stages: object[]) => YAML.stringify({ id: "team", name: "团队交付", stages });
async function started(stages: object[]) {
  const ctx = setup();
  saveFlow(ctx.app, flow(stages), "user");
  await startFlow(ctx.app, ctx.item.id, "team", owner);
  return ctx;
}
/** The latest move of a stage into `to` (the flow's own closing line comes after it on the last stage). */
const lastLog = (app: App, itemId: string, stageId: string, to = "done") => stageLog(app, itemId).find((l) => l.stageId === stageId && l.toState === to && l.fromState !== to)!;

describe("定义里的人", () => {
  it("保存时认人：id、唯一的名字、owner、item-owner；不存在、停用和观察者都被拒", () => {
    const { app } = setup();
    createUser(app, { id: "obs", name: "旁观者", role: "observer" });
    const ok = parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: { person: "item-owner" }, gate: { person: "xl" } }, { id: "c", name: "验收", by: { person: "owner" } }]));
    expect(ok.stages.map((s) => [s.by, s.gate])).toEqual([[{ person: "小王" }, "auto"], [{ person: "item-owner" }, { person: "xl" }], [{ person: "owner" }, "auto"]]);
    expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小赵" } }]))).toThrow("没有这个人：小赵");
    run(app.db, "update users set disabled_at=? where id='xw'", new Date().toISOString());
    expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小王" } }]))).toThrow("现在不能用 omem");
    expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: "wait", gate: { person: "旁观者" } }]))).toThrow("观察者");
    // The schema alone (no app) takes the shape; only saving checks who it names.
    expect(() => parseFlow(flow([{ id: "a", name: "联调", by: { person: "" } }]))).toThrow("person 不能为空");
    expect(() => parseFlow(flow([{ id: "a", name: "联调", by: "wait", gate: { someone: "x" } }]))).toThrow("关卡只能是");
  });
  it("说法里写出是谁做、谁确认开始", () => {
    const { app } = setup();
    const f = parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "xw" }, gate: { person: "小林" } }, { id: "b", name: "上线", by: { person: "item-owner" } }]));
    const a = describeStage(f.stages[0], personLabel(app)), b = describeStage(f.stages[1], personLabel(app));
    expect(a.carrier).toBe("小王来做");
    expect(a.gate).toContain("小林");
    expect(a.done).toContain("小王说做完了");
    expect(b.carrier).toBe("事项主人来做");
  });
  it("开始时人要读得到事项；item-owner 落到事项主人自己", async () => {
    const { app, item, s } = setup();
    saveFlow(app, flow([{ id: "a", name: "联调", by: { person: "小周" } }]), "user");
    await expect(startFlow(app, item.id, "team", owner)).rejects.toThrow("小周 读不到「退款改造」");
    saveFlow(app, flow([{ id: "a", name: "联调", by: { person: "item-owner" } }]), "user");
    await startFlow(app, item.id, "team", owner);
    expect(s("a")).toMatchObject({ state: "doing", waitingOn: "owner", assignee: "owner", by: "person:owner" });
    expect(getAsk(app, s("a").askId!).userId).toBe("owner");
  });
});

describe("by: person", () => {
  it("到了就等他、卡片发给他、出现在他的等我的；他说做完了就往下走", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: "wait" }]);
    expect(s("a")).toMatchObject({ state: "doing", waitingOn: "小王", assignee: "xw", by: "person:xw" });
    const ask = getAsk(app, s("a").askId!);
    expect(ask).toMatchObject({ userId: "xw", status: "pending" });
    expect(ask.options.map((o) => o.label)).toEqual(["做完了", "做不了"]);
    // The item's owner hears of it, not urgently.
    const notes = all<{ body: string; urgency: string }>(app.db, "select body, json_extract(context,'$.urgency') urgency from notifications where user_id='owner'");
    expect(notes.some((n) => n.body.includes("交给小王") && n.urgency === "later")).toBe(true);
    // His 等我的 and the daily card's source; not the owner's.
    expect((await pendingView(app, "xw")).pending.some((p) => p.askId === ask.id)).toBe(true);
    expect(personStagesFor(app, "xw")).toMatchObject([{ itemId: item.id, stageId: "a", kind: "do", itemOwner: "owner" }]);
    expect((await pendingView(app, "owner")).gates.some((g) => g.itemId === item.id && g.stage.id === "a")).toBe(false);
    // The page: who holds it, and his card for him only.
    expect(flowView(app, item.id).stages[0]).toMatchObject({ carrier: { kind: "person", label: "小王" }, assignee: { id: "xw", name: "小王" } });
    expect(flowStageCards(app, item.id, "xw").get("a")?.askId).toBe(ask.id);
    expect(flowStageCards(app, item.id, "owner").get("a")).toMatchObject({ askId: null, options: [] });
    await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow();
    await answerAsk(app, ask.id, { choice: 0, by: "xw" });
    expect(s("a").state).toBe("done");
    expect(lastLog(app, item.id, "a")).toMatchObject({ actor: "person", note: "小王做完了" });
    expect(s("b").state).toBe("doing");
    expect(personStagesFor(app, "xw")).toEqual([]);
  });
  it("他每天的事项卡里列出流程里交给他的那一段", async () => {
    const { app, item } = await started([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: "wait" }]);
    const { buildToday } = await import("../../../src/context/items/today.ts");
    const card = await buildToday(app, new Date(), "xw");
    expect(card?.question).toContain("流程里交给你的");
    expect(card?.question).toContain("交给你做");
    expect(card?.question).toContain(`#/items/${item.id}/flow?stage=a`);
    // The owner's card does not list a stage that is 小王's.
    expect((await buildToday(app, new Date(), "owner"))?.question ?? "").not.toContain("流程里交给你的");
  });
  it("事项主人和本人可以代他做完，记下是谁代的", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    await ownerAction(app, item.id, "a", "done", undefined, "owner");
    expect(s("a").state).toBe("done");
    expect(lastLog(app, item.id, "a")).toMatchObject({ actor: "owner", note: "本人代小王做完了" });
    // A member's own item: its owner does it for the person; 本人 may too.
    const member = upsertItem(app, undefined, { title: "对账脚本", spaceId: "proj", userId: "xl" }, "user");
    await startFlow(app, member.id, "team", { actor: "owner", userId: "xl" });
    await ownerAction(app, member.id, "a", "done", "接口已经通了", "xl");
    expect(lastLog(app, member.id, "a").note).toBe("小林代小王：接口已经通了");
  });
  it("他说做不了就交回事项主人；事项主人处理后再交给他", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    await answerAsk(app, s("a").askId!, { choice: 1, text: "做不了：测试环境没开", by: "xw" });
    expect(s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", assignee: null });
    expect(s("a").note).toContain("小王说做不了");
    const blocked = getAsk(app, s("a").askId!);
    expect(blocked.userId).toBe("owner");
    await answerAsk(app, blocked.id, { choice: blocked.options.findIndex((o) => o.label === "我已处理，继续"), by: "owner" });
    expect(s("a")).toMatchObject({ state: "doing", assignee: "xw" });
    expect(getAsk(app, s("a").askId!).userId).toBe("xw");
  });
  it("别人替他说做完了先问他；要本人点头的，他说了再问本人", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" }, done: "confirm" }]);
    const r = createRun(app, { userId: "owner", kind: "agent", spaceId: "proj", title: "核对" });
    await reportStage(app, item.id, "a", { state: "done", note: "接口已联调", evidence: [r.id] }, { actor: "assistant", userId: "owner", runId: r.id });
    const check = getAsk(app, s("a").askId!);
    expect(check).toMatchObject({ userId: "xw" });
    expect(s("a")).toMatchObject({ state: "doing", assignee: "xw" });
    expect(personStagesFor(app, "xw")[0]?.kind).toBe("check");
    await answerAsk(app, check.id, { choice: 0, by: "xw" });
    const nod = getAsk(app, s("a").askId!);
    expect(nod.userId).toBe("owner");
    expect(nod.question).toContain("小王说这一段做完了");
    expect(s("a")).toMatchObject({ state: "doing", waitingOn: "owner", assignee: null });
    await answerAsk(app, nod.id, { choice: 0, by: "owner" });
    expect(s("a").state).toBe("done");
  });
  it("他自己的运行交 done 要带依据，算他自己说的", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    const ctx = { app, userId: "xw", runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" as const };
    expect((await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "done", note: "联调完了" })).text).toContain("依据");
    expect((await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "skip", note: "不做了" })).text).toContain("不能由你跳过");
    const r = createRun(app, { kind: "agent", spaceId: "proj", title: "联调记录", userId: "xw" });
    await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "done", note: "联调完了", evidence: [r.id] });
    expect(s("a").state).toBe("done");
    expect(lastLog(app, item.id, "a").actor).toBe("person");
  });
  it("他只能补录交给他的那一段", async () => {
    const { app, item, s } = await started([{ id: "a", name: "准备", by: "wait" }, { id: "b", name: "联调", by: { person: "小王" } }]);
    await expect(recordStage(app, item.id, "a", "已经准备好了", [], "xw")).rejects.toThrow("只有事项本人能补录");
    await recordStage(app, item.id, "b", "上周就联调过了", [], "xw");
    expect(s("b")).toMatchObject({ state: "done", by: "person:xw" });
    expect(lastLog(app, item.id, "b").note).toBe("小王补录：上周就联调过了");
  });
});

describe("gate: person", () => {
  it("只有那个人、事项主人或本人能确认开始", async () => {
    const { app, item, s } = await started([{ id: "a", name: "上线", by: "wait", gate: { person: "小林" } }]);
    expect(s("a")).toMatchObject({ state: "gated", waitingOn: "小林", assignee: "xl" });
    const ask = getAsk(app, s("a").askId!);
    expect(ask).toMatchObject({ userId: "xl" });
    expect(ask.options.map((o) => o.label)).toEqual(["开始", "先别做"]);
    expect(personStagesFor(app, "xl")[0]).toMatchObject({ kind: "start", stageId: "a" });
    // The board: “等你确认” for him, “等 小林” for the owner; in his “等我的” filter, not in the owner's.
    expect(flowBoard(app, "xl").find((r) => r.itemId === item.id)).toMatchObject({ waiting: "you", waitingOn: "小林" });
    expect(flowBoard(app, "owner").find((r) => r.itemId === item.id)).toMatchObject({ waiting: "person", waitingOn: "小林" });
    expect(flowBoard(app, "xl", "mine").map((r) => r.itemId)).toContain(item.id);
    expect(flowBoard(app, "owner", "mine").map((r) => r.itemId)).not.toContain(item.id);
    await expect(ownerAction(app, item.id, "a", "confirm", "", "xw")).rejects.toThrow("只有事项本人能处理流程");
    await expect(answerAsk(app, ask.id, { choice: 0, by: "xw" })).rejects.toThrow();
    // He holds it first: still his, still in his list.
    await answerAsk(app, ask.id, { choice: 1, by: "xl" });
    expect(s("a")).toMatchObject({ state: "gated", assignee: "xl", askId: null });
    expect((await pendingView(app, "xl")).gates.some((g) => g.itemId === item.id && g.stage.id === "a")).toBe(true);
    await ownerAction(app, item.id, "a", "confirm", "", "xl");
    expect(s("a").state).toBe("doing");
    expect(stageLog(app, item.id).find((l) => l.stageId === "a" && l.toState === "pending")).toMatchObject({ actor: "person", note: "小林同意开始" });
  });
  it("本人可以替他确认成员事项上的关卡", async () => {
    const { app, s: _s } = setup();
    saveFlow(app, flow([{ id: "a", name: "上线", by: "wait", gate: { person: "小林" } }]), "user");
    const member = upsertItem(app, undefined, { title: "对账脚本", spaceId: "proj", userId: "xw" }, "user");
    await startFlow(app, member.id, "team", { actor: "owner", userId: "xw" });
    expect(getStage(app, member.id, "a")).toMatchObject({ state: "gated", assignee: "xl" });
    await ownerAction(app, member.id, "a", "confirm", "", "owner");
    expect(getStage(app, member.id, "a").state).toBe("doing");
    expect(stageLog(app, member.id).find((l) => l.toState === "pending" && l.stageId === "a")?.note).toBe("本人代小林同意开始");
  });
});

describe("承担人的权限", () => {
  it("网页上能处理自己那一段，改不了事项别的内容，读不到事项就不给", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: "wait" }]);
    const server = await startServer(app, { port: 0, quiet: true }); servers.push(server);
    const as = (userId: string) => ({ authorization: `Bearer ${createApiToken(app, userId, "test")}` });
    const post = (userId: string, path: string, payload: object = {}) => server.inject({ method: "POST", url: `/api/items/${item.id}/flow/${path}`, headers: as(userId), payload });
    // Not his to skip, reopen or stop; nor to edit the item.
    expect((await post("xw", "stages/a/skip", { note: "不做了" })).statusCode).toBe(403);
    expect((await post("xw", "stages/b/done", { note: "上线了" })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: `/api/items/${item.id}/flow`, headers: as("xw") })).statusCode).toBe(403);
    expect((await server.inject({ method: "PATCH", url: `/api/items/${item.id}`, headers: as("xw"), payload: { title: "改个名" } })).statusCode).toBe(403);
    expect(() => requireItem(app, item.id, "xw", "write")).toThrow();
    await expect(stopFlow(app, item.id, "xw")).rejects.toThrow();
    // Someone else in the space holds nothing here.
    expect((await post("xl", "stages/a/done")).statusCode).toBe(403);
    // His page shows his card; his click finishes his stage.
    const page = await server.inject({ method: "GET", url: `/api/items/${item.id}/flow`, headers: as("xw") });
    expect(page.statusCode).toBe(200);
    expect(page.json().stages[0]).toMatchObject({ assignee: { id: "xw" }, card: { askId: s("a").askId } });
    const done = await post("xw", "stages/a/done");
    expect(done.statusCode).toBe(200);
    expect(s("a").state).toBe("done");
    // Once he cannot read the item, the stage is no longer his to answer.
    const later = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    run(later.app.db, "delete from space_members where space_id='proj' and user_id='xw'");
    const server2 = await startServer(later.app, { port: 0, quiet: true }); servers.push(server2);
    const res = await server2.inject({ method: "POST", url: `/api/items/${later.item.id}/flow/stages/a/done`, headers: { authorization: `Bearer ${createApiToken(later.app, "xw", "test")}` }, payload: {} });
    expect(res.statusCode).toBeGreaterThanOrEqual(403);
    expect(later.s("a").state).toBe("doing");
    expect(personStagesFor(later.app, "xw")).toEqual([]);
  });
});

describe("ask_member_progress 不写人", () => {
  it("问当前阶段的承担人；没有或不止一个时要写人", async () => {
    const { app, item } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    const r = createRun(app, { kind: "ask", spaceId: "personal", title: "问进展", userId: "owner" });
    const ctx = { app, userId: "owner", runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "user" as const };
    const out = await callTool(ctx, "ask_member_progress", { item_id: item.id, question: "联调到哪了？" });
    expect(out.text).toContain("小王");
    const other = upsertItem(app, undefined, { title: "合同评审", spaceId: "proj" }, "user");
    expect((await callTool(ctx, "ask_member_progress", { item_id: other.id, question: "到哪了？" })).text).toContain("没有交给别人的阶段");
  });
});

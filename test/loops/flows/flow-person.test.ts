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
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { requireItem } from "../../../src/context/items/access.ts";
import { pendingView } from "../../../src/context/items/pending.ts";
import { describeStage, parseFlow, parseFlowForSave, saveFlow } from "../../../src/loops/flows/definitions.ts";
import { flowStageCards, flowView, ownerAction, recordStage, reportStage, startFlow, stopFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, stageLog } from "../../../src/loops/flows/store.ts";
import { personLabel, personStagesFor } from "../../../src/loops/flows/people.ts";
import { queueReconcile } from "../../../src/loops/flows/reconcile.ts";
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
async function setup() {
  const app = await testApp(); apps.push(app);
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  for (const [id, name] of [["xw", "小王"], ["xl", "小林"], ["xz", "小周"]] as const) await createUser(app, { id, name });
  await addMember(app, "proj", "xw", "editor");
  await addMember(app, "proj", "xl", "editor");
  await addMember(app, "other", "xz", "editor");
  // 小王 and 小林 may read other people's items in 项目 A (“看事项”); 小周 is not in it at all.
  for (const id of ["xw", "xl"]) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space','proj','allow',?,'owner')", id, new Date().toISOString());
  const item = await upsertItem(app, undefined, { title: "退款改造", detail: "按行退款", spaceId: "proj" }, "user");
  return { app, item, s: (id: string) => getStage(app, item.id, id) };
}
const flow = (stages: object[]) => YAML.stringify({ id: "team", name: "团队交付", stages });
async function started(stages: object[]) {
  const ctx = await setup();
  await saveFlow(ctx.app, flow(stages), "user");
  await startFlow(ctx.app, ctx.item.id, "team", owner);
  return ctx;
}
/** The latest move of a stage into `to` (the flow's own closing line comes after it on the last stage). */
const lastLog = async (app: App, itemId: string, stageId: string, to = "done") => (await stageLog(app, itemId)).find((l) => l.stageId === stageId && l.toState === to && l.fromState !== to)!;

describe("定义里的人", () => {
  it("保存时认人：id、唯一的名字、owner、item-owner；不存在、停用和观察者都被拒", async () => {
    const { app } = await setup();
    await createUser(app, { id: "obs", name: "旁观者", role: "observer" });
    const ok = await parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: { person: "item-owner" }, gate: { person: "xl" } }, { id: "c", name: "验收", by: { person: "owner" } }]), "owner");
    expect(ok.stages.map((s) => [s.by, s.gate])).toEqual([[{ person: "小王" }, "auto"], [{ person: "item-owner" }, { person: "xl" }], [{ person: "owner" }, "auto"]]);
    await expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小赵" } }]), "owner")).rejects.toThrow("没有这个人：小赵");
    await run(app.db, "update users set disabled_at=? where id='xw'", new Date().toISOString());
    await expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "小王" } }]), "owner")).rejects.toThrow("现在不能用 omem");
    await expect(() => parseFlowForSave(app, flow([{ id: "a", name: "联调", by: "wait", gate: { person: "旁观者" } }]), "owner")).rejects.toThrow("观察者");
    // The schema alone (no app) takes the shape; only saving checks who it names.
    expect(() => parseFlow(flow([{ id: "a", name: "联调", by: { person: "" } }]))).toThrow("person 不能为空");
    expect(() => parseFlow(flow([{ id: "a", name: "联调", by: "wait", gate: { someone: "x" } }]))).toThrow("关卡只能是");
  });
  it("说法里写出是谁做、谁确认开始", async () => {
    const { app } = await setup();
    const f = await parseFlowForSave(app, flow([{ id: "a", name: "联调", by: { person: "xw" }, gate: { person: "小林" } }, { id: "b", name: "上线", by: { person: "item-owner" } }]), "owner");
    const a = await describeStage(f.stages[0], personLabel(app)), b = await describeStage(f.stages[1], personLabel(app));
    expect(a.carrier).toBe("小王来做");
    expect(a.gate).toContain("小林");
    expect(a.done).toContain("小王说做完了");
    expect(b.carrier).toBe("事项主人来做");
  });
  it("开始时人要读得到事项；item-owner 落到事项主人自己", async () => {
    const { app, item, s } = await setup();
    await saveFlow(app, flow([{ id: "a", name: "联调", by: { person: "小周" } }]), "user");
    await expect(startFlow(app, item.id, "team", owner)).rejects.toThrow("小周 读不到「退款改造」");
    await saveFlow(app, flow([{ id: "a", name: "联调", by: { person: "item-owner" } }]), "user");
    await startFlow(app, item.id, "team", owner);
    expect(await s("a")).toMatchObject({ state: "doing", waitingOn: "owner", assignee: "owner", by: "person:owner" });
    expect((await getAsk(app, (await s("a")).askId!)).userId).toBe("owner");
  });
});

describe("by: person", () => {
  it("到了就等他、卡片发给他、出现在他的等我的；他说做完了就往下走", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: "wait" }]);
    expect(await s("a")).toMatchObject({ state: "doing", waitingOn: "小王", assignee: "xw", by: "person:xw" });
    const ask = await getAsk(app, (await s("a")).askId!);
    expect(ask).toMatchObject({ userId: "xw", status: "pending" });
    expect(ask.options.map((o) => o.label)).toEqual(["做完了", "做不了"]);
    // The item's owner hears of it, not urgently.
    const notes = await all<{ body: string; urgency: string }>(app.db, "select body, json_extract(context,'$.urgency') urgency from notifications where user_id='owner'");
    expect(notes.some((n) => n.body.includes("交给小王") && n.urgency === "later")).toBe(true);
    // His 等我的 and the daily card's source; not the owner's.
    expect((await pendingView(app, "xw")).pending.some((p) => p.askId === ask.id)).toBe(true);
    expect(await personStagesFor(app, "xw")).toMatchObject([{ itemId: item.id, stageId: "a", kind: "do", itemOwner: "owner" }]);
    expect((await pendingView(app, "owner")).gates.some((g) => g.itemId === item.id && g.stage.id === "a")).toBe(false);
    // The page: who holds it, and his card for him only.
    expect((await flowView(app, item.id)).stages[0]).toMatchObject({ carrier: { kind: "person", label: "小王" }, assignee: { id: "xw", name: "小王" } });
    expect((await flowStageCards(app, item.id, "xw")).get("a")?.askId).toBe(ask.id);
    expect((await flowStageCards(app, item.id, "owner")).get("a")).toMatchObject({ askId: null, options: [] });
    await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow();
    await answerAsk(app, ask.id, { choice: 0, by: "xw" });
    expect((await s("a")).state).toBe("done");
    expect(await lastLog(app, item.id, "a")).toMatchObject({ actor: "person", note: "小王做完了" });
    expect((await s("b")).state).toBe("doing");
    expect(await personStagesFor(app, "xw")).toEqual([]);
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
    expect((await s("a")).state).toBe("done");
    expect(await lastLog(app, item.id, "a")).toMatchObject({ actor: "owner", note: "本人代小王做完了" });
    // A member's own item: its owner does it for the person; 本人 may too.
    const member = await upsertItem(app, undefined, { title: "对账脚本", spaceId: "proj", userId: "xl" }, "user");
    await startFlow(app, member.id, "team", { actor: "owner", userId: "xl" });
    await ownerAction(app, member.id, "a", "done", "接口已经通了", "xl");
    expect((await lastLog(app, member.id, "a")).note).toBe("小林代小王：接口已经通了");
  });
  it("他说做不了就交回事项主人；事项主人处理后再交给他", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    await answerAsk(app, (await s("a")).askId!, { choice: 1, text: "做不了：测试环境没开", by: "xw" });
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", assignee: null });
    expect((await s("a")).note).toContain("小王说做不了");
    const blocked = await getAsk(app, (await s("a")).askId!);
    expect(blocked.userId).toBe("owner");
    await answerAsk(app, blocked.id, { choice: blocked.options.findIndex((o) => o.label === "我已处理，继续"), by: "owner" });
    expect(await s("a")).toMatchObject({ state: "doing", assignee: "xw" });
    expect((await getAsk(app, (await s("a")).askId!)).userId).toBe("xw");
  });
  it("核对进展时不能替指定的人确认完成", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    const card = (await s("a")).askId;
    const r = (await queueReconcile(app, item.id, new Date(Date.now() + 7 * 3600_000)))!;
    await run(app.db, "update runs set status='running' where id=?", r.id);
    await setRunOutput(app, r.id, { reconcileVersions: { a: (await stageLog(app, item.id))[0].id } });
    await expect(reportStage(app, item.id, "a", { state: "done", note: "接口已联调", evidence: [r.id] }, { actor: "flow-reconcile", userId: "owner", runId: r.id })).rejects.toThrow("承担人");
    expect(await s("a")).toMatchObject({ state: "doing", assignee: "xw", askId: card });
    expect((await getAsk(app, card!)).status).toBe("pending");
  });
  it.each([["小王", "xw"], ["item-owner", "owner"]])("助手重复交结果仍等 %s 确认，原卡显示最新结论", async (person, userId) => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person } }, { id: "b", name: "上线", by: "wait" }]);
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "proj", title: "核对" });
    const ctx = { app, userId: "owner", runId: r.id, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" as const };
    const submit = (note: string) => callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "done", note, evidence: [r.id] });
    expect((await submit("接口已联调")).isError).not.toBe(true);
    const first = (await s("a")).askId;
    expect(first).toBeTruthy();
    expect((await submit("补查退款接口也已通过")).isError).not.toBe(true);
    expect(await s("a")).toMatchObject({ state: "doing", askId: first });
    expect((await s("b")).state).toBe("pending");
    const check = await getAsk(app, first!);
    expect(check).toMatchObject({ userId, status: "pending" });
    expect(check.question).toContain("补查退款接口也已通过");
    await answerAsk(app, check.id, { choice: 0, by: userId });
    expect((await s("b")).state).toBe("doing");
  });
  it("别人替他说做完了先问他；要本人点头的，他说了再问本人", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" }, done: "confirm" }]);
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "proj", title: "核对" });
    await reportStage(app, item.id, "a", { state: "done", note: "接口已联调", evidence: [r.id] }, { actor: "assistant", userId: "owner", runId: r.id });
    const check = await getAsk(app, (await s("a")).askId!);
    expect(check).toMatchObject({ userId: "xw" });
    expect(await s("a")).toMatchObject({ state: "doing", assignee: "xw" });
    expect((await personStagesFor(app, "xw"))[0]?.kind).toBe("check");
    await reportStage(app, item.id, "a", { state: "done", note: "退款接口也已联调", evidence: [r.id] }, { actor: "assistant", userId: "owner", runId: r.id });
    expect(await s("a")).toMatchObject({ state: "doing", assignee: "xw", askId: check.id });
    await answerAsk(app, check.id, { choice: 0, by: "xw" });
    const nod = await getAsk(app, (await s("a")).askId!);
    expect(nod.userId).toBe("owner");
    expect(nod.question).toContain("小王说这一段做完了");
    expect(await s("a")).toMatchObject({ state: "doing", waitingOn: "owner", assignee: null });
    await answerAsk(app, nod.id, { choice: 0, by: "owner" });
    expect((await s("a")).state).toBe("done");
  });
  it("他自己的运行交 done 要带依据，算他自己说的", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    const ctx = { app, userId: "xw", runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" as const };
    expect((await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "done", note: "联调完了" })).text).toContain("依据");
    expect((await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "skip", note: "不做了" })).text).toContain("不能由你跳过");
    const r = await createRun(app, { kind: "agent", spaceId: "proj", title: "联调记录", userId: "xw" });
    await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "done", note: "联调完了", evidence: [r.id] });
    expect((await s("a")).state).toBe("done");
    expect((await lastLog(app, item.id, "a")).actor).toBe("person");
  });
  it("他只能补录交给他的那一段", async () => {
    const { app, item, s } = await started([{ id: "a", name: "准备", by: "wait" }, { id: "b", name: "联调", by: { person: "小王" } }]);
    await expect(recordStage(app, item.id, "a", "已经准备好了", [], "xw")).rejects.toThrow("只有事项本人能补录");
    await recordStage(app, item.id, "b", "上周就联调过了", [], "xw");
    expect(await s("b")).toMatchObject({ state: "done", by: "person:xw" });
    expect((await lastLog(app, item.id, "b")).note).toBe("小王补录：上周就联调过了");
  });
  it("新一轮等事项主人同意时，指定的人不能用补录放行", async () => {
    const { app, item, s } = await setup();
    await saveFlow(app, YAML.stringify({ id: "team", name: "团队交付", repeat: { from: "a", every: "done", auto: 0 },
      stages: [{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "核对", by: "wait", needs: [] }] }), "user");
    await startFlow(app, item.id, "team", owner);
    await ownerAction(app, item.id, "a", "done", "联调通过", "xw");
    await ownerAction(app, item.id, "b", "done", "已核对", "owner");
    const card = (await s("a")).askId!;
    await expect(recordStage(app, item.id, "a", "上周已联调", [], "xw")).rejects.toThrow("事项本人");
    expect((await getAsk(app, card)).status).toBe("pending");
    expect((await s("b")).state).toBe("pending");
    await answerAsk(app, card, { choice: 0, by: "owner" });
    expect(await s("a")).toMatchObject({ state: "doing", assignee: "xw" });
  });
});

describe("gate: person", () => {
  it("本人同意开新一轮后，仍等指定的人放行第一段", async () => {
    const { app, item, s } = await setup();
    await saveFlow(app, YAML.stringify({ id: "team", name: "团队交付", repeat: { from: "a", every: "done", auto: 0 },
      stages: [{ id: "a", name: "上线", by: "wait", gate: { person: "小林" } }] }), "user");
    await startFlow(app, item.id, "team", owner);
    await answerAsk(app, (await s("a")).askId!, { choice: 0, by: "xl" });
    await ownerAction(app, item.id, "a", "done", "已上线", "owner");
    expect(await s("a")).toMatchObject({ round: 2, state: "gated", control: { gateLimit: true } });
    await answerAsk(app, (await s("a")).askId!, { choice: 0, by: "owner" });
    expect(await s("a")).toMatchObject({ state: "gated", assignee: "xl", control: { gateLimit: false } });
    await answerAsk(app, (await s("a")).askId!, { choice: 0, by: "xl" });
    expect(await s("a")).toMatchObject({ state: "doing", attempt: 1 });
  });
  it("只有那个人、事项主人或本人能确认开始", async () => {
    const { app, item, s } = await started([{ id: "a", name: "上线", by: "wait", gate: { person: "小林" } }]);
    expect(await s("a")).toMatchObject({ state: "gated", waitingOn: "小林", assignee: "xl" });
    const ask = await getAsk(app, (await s("a")).askId!);
    expect(ask).toMatchObject({ userId: "xl" });
    expect(ask.options.map((o) => o.label)).toEqual(["开始", "先别做"]);
    expect((await personStagesFor(app, "xl"))[0]).toMatchObject({ kind: "start", stageId: "a" });
    // The board: “等你确认” for him, “等 小林” for the owner; in his “等我的” filter, not in the owner's.
    expect((await flowBoard(app, "xl")).find((r) => r.itemId === item.id)).toMatchObject({ waiting: "you", waitingOn: "小林" });
    expect((await flowBoard(app, "owner")).find((r) => r.itemId === item.id)).toMatchObject({ waiting: "person", waitingOn: "小林" });
    expect((await flowBoard(app, "xl", "mine")).map((r) => r.itemId)).toContain(item.id);
    expect((await flowBoard(app, "owner", "mine")).map((r) => r.itemId)).not.toContain(item.id);
    await expect(ownerAction(app, item.id, "a", "confirm", "", "xw")).rejects.toThrow("只有事项本人能处理流程");
    await expect(answerAsk(app, ask.id, { choice: 0, by: "xw" })).rejects.toThrow();
    // He holds it first: still his, still in his list.
    await answerAsk(app, ask.id, { choice: 1, by: "xl" });
    expect(await s("a")).toMatchObject({ state: "gated", assignee: "xl", askId: null });
    expect((await pendingView(app, "xl")).gates.some((g) => g.itemId === item.id && g.stage.id === "a")).toBe(true);
    await ownerAction(app, item.id, "a", "confirm", "", "xl");
    expect((await s("a")).state).toBe("doing");
    expect((await stageLog(app, item.id)).find((l) => l.stageId === "a" && l.toState === "pending")).toMatchObject({ actor: "person", note: "小林同意开始" });
  });
  it("本人可以替他确认成员事项上的关卡", async () => {
    const { app, s: _s } = await setup();
    await saveFlow(app, flow([{ id: "a", name: "上线", by: "wait", gate: { person: "小林" } }]), "user");
    const member = await upsertItem(app, undefined, { title: "对账脚本", spaceId: "proj", userId: "xw" }, "user");
    await startFlow(app, member.id, "team", { actor: "owner", userId: "xw" });
    expect(await getStage(app, member.id, "a")).toMatchObject({ state: "gated", assignee: "xl" });
    await ownerAction(app, member.id, "a", "confirm", "", "owner");
    expect((await getStage(app, member.id, "a")).state).toBe("doing");
    expect((await stageLog(app, member.id)).find((l) => l.toState === "pending" && l.stageId === "a")?.note).toBe("本人代小林同意开始");
  });
});

describe("承担人的权限", () => {
  it("网页上能处理自己那一段，改不了事项别的内容，读不到事项就不给", async () => {
    const { app, item, s } = await started([{ id: "a", name: "联调", by: { person: "小王" } }, { id: "b", name: "上线", by: "wait" }]);
    const server = await startServer(app, { port: 0, quiet: true }); servers.push(server);
    const as = async (userId: string) => ({ authorization: `Bearer ${await createApiToken(app, userId, "test")}` });
    const post = async (userId: string, path: string, payload: object = {}) => server.inject({ method: "POST", url: `/api/items/${item.id}/flow/${path}`, headers: await as(userId), payload });
    // Not his to skip, reopen or stop; nor to edit the item.
    expect((await post("xw", "stages/a/skip", { note: "不做了" })).statusCode).toBe(403);
    expect((await post("xw", "stages/b/done", { note: "上线了" })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url: `/api/items/${item.id}/flow`, headers: await as("xw") })).statusCode).toBe(403);
    expect((await server.inject({ method: "PATCH", url: `/api/items/${item.id}`, headers: await as("xw"), payload: { title: "改个名" } })).statusCode).toBe(403);
    await expect(() => requireItem(app, item.id, "xw", "write")).rejects.toThrow();
    await expect(stopFlow(app, item.id, "xw")).rejects.toThrow();
    // Someone else in the space holds nothing here.
    expect((await post("xl", "stages/a/done")).statusCode).toBe(403);
    // His page shows his card; his click finishes his stage.
    const page = await server.inject({ method: "GET", url: `/api/items/${item.id}/flow`, headers: await as("xw") });
    expect(page.statusCode).toBe(200);
    expect(page.json().stages[0]).toMatchObject({ assignee: { id: "xw" }, card: { askId: (await s("a")).askId } });
    const done = await post("xw", "stages/a/done");
    expect(done.statusCode).toBe(200);
    expect((await s("a")).state).toBe("done");
    // Once he cannot read the item, the stage is no longer his to answer.
    const later = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    await run(later.app.db, "delete from space_members where space_id='proj' and user_id='xw'");
    const server2 = await startServer(later.app, { port: 0, quiet: true }); servers.push(server2);
    const res = await server2.inject({ method: "POST", url: `/api/items/${later.item.id}/flow/stages/a/done`, headers: { authorization: `Bearer ${await createApiToken(later.app, "xw", "test")}` }, payload: {} });
    expect(res.statusCode).toBeGreaterThanOrEqual(403);
    expect((await later.s("a")).state).toBe("doing");
    expect(await personStagesFor(later.app, "xw")).toEqual([]);
  });
});

describe("ask_member_progress 不写人", () => {
  it("问当前阶段的承担人；没有或不止一个时要写人", async () => {
    const { app, item } = await started([{ id: "a", name: "联调", by: { person: "小王" } }]);
    const r = await createRun(app, { kind: "ask", spaceId: "personal", title: "问进展", userId: "owner" });
    const ctx = { app, userId: "owner", runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "user" as const };
    const out = await callTool(ctx, "ask_member_progress", { item_id: item.id, question: "联调到哪了？" });
    expect(out.text).toContain("小王");
    const other = await upsertItem(app, undefined, { title: "合同评审", spaceId: "proj" }, "user");
    expect((await callTool(ctx, "ask_member_progress", { item_id: other.id, question: "到哪了？" })).text).toContain("没有交给别人的阶段");
  });
});

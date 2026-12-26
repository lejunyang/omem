import { seqMap } from "../../../src/core/seq.ts";
import { afterAll, describe, expect, it } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { changeLongTask, confirmLongTaskBrief, getLongTask, longTaskInThread, saveLongTaskReport, startLongTask } from "../../../src/loops/supervise/long-tasks.ts";
import { askFollowAi, submitSupervisorReport } from "../../../src/loops/supervise/supervisor-report.ts";
import { supervisorState } from "../../../src/loops/supervise/supervisor.ts";
import { createWorkerAsk } from "../../../src/loops/supervise/supervisor-code.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { reportSchema } from "../../../src/loops/supervise/supervisor-schema.ts";
import { createThread, getThread, resolveThread, setChatSettings, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { dueItems, itemExpiry } from "../../../src/context/items/changes/expiry.ts";
import { getItem, itemEvents } from "../../../src/context/items/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const opened: App[] = [];
async function setup() {
  const app = await testApp();
  opened.push(app);
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.agents.tiers.strong = { profile: "demo" };
  return app;
}
afterAll(() => { for (const app of opened.splice(0)) app.db.close(); });
const input = { spaceId: "personal", userId: "owner", goal: "  核对两处接口\n保留示例。  " };

describe("长任务存储和授权", () => {
  it("保留原话，创建关联事项和独立会话，立即叫醒一次", async () => {
    const app = await setup();
    const parent = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const task = await startLongTask(app, { ...input, threadId: parent.id });
    expect(task).toMatchObject({ status: "draft", goal: input.goal, ai: { profile: "demo" }, budget: { dailyWakes: 40 } });
    expect(await getItem(app, task.itemId)).toMatchObject({ kind: "watch", detail: input.goal });
    expect(await getThread(app, task.threadId)).toMatchObject({ parentId: parent.id, settings: { itemId: task.itemId } });
    expect(await longTaskInThread(app, parent.id)).toBeNull();
    expect((await longTaskInThread(app, task.threadId))?.id).toBe(task.id);
    expect(await one(app.db, "select state from long_tasks where id=?", task.id)).toEqual({ state: "{}" });
    expect(await all(app.db, "select status from runs where lane=?", "supervisor:" + task.id)).toEqual([{ status: "queued" }]);
    await expect(() => startLongTask(app, { ...input, ai: { profile: "unknown" } })).rejects.toThrow();
    expect(await all(app.db, "select id from items")).toHaveLength(1);
  });

  it("飞书子会话等话题创建期间，主群消息仍进入发起会话", async () => {
    const app = await setup();
    const parent = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "group", settings: { lastMessageId: "om_request" } });
    await setChatSettings(app, "lark", "group", { mode: "chat" });
    const task = await startLongTask(app, { ...input, threadId: parent.id });
    await updateThread(app, parent.id, { settings: { lastMessageId: "om_next" } });
    expect((await getThread(app, task.threadId)).settings.lastMessageId).toBe("om_request");
    expect((await resolveThread(app, { userId: "owner", channel: "lark", chatId: "group" })).thread.id).toBe(parent.id);
    await run(app.db, "update conversations set external_id='group#topic' where id=?", task.threadId);
    expect((await resolveThread(app, { userId: "owner", channel: "lark", chatId: "group", topicId: "topic" })).thread.id).toBe(task.threadId);
  });

  it("草案暂停再继续仍需确认，补充按原话追加，修改预算保留其余上限", async () => {
    const app = await setup(), task = await startLongTask(app, input);
    const change = (c: Parameters<typeof changeLongTask>[2]) => changeLongTask(app, task.id, c);
    expect((await change({ action: "pause" })).status).toBe("paused");
    expect(await itemExpiry(app, await getItem(app, task.itemId))).toBeNull();
    expect((await dueItems(app, { withinDays: 30 })).map(entry => entry.item.id)).not.toContain(task.itemId);
    expect((await change({ action: "resume" })).status).toBe("draft");
    await expect(() => confirmLongTaskBrief(app, task.id, { constraints: ["只改说明"] })).rejects.toThrow(/完成条件/);
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["两个入口通过"], constraints: ["只改说明"] });
    const text = "  范围增加一页\n注意换行  ";
    await change({ action: "supplement", text });
    await change({ action: "supplement", text: "按原范围收尾" });
    expect(await change({ action: "budget", budget: { hours: 2.5 } })).toMatchObject({ status: "active", goal: input.goal,
      budget: { ...task.budget, hours: 2.5 }, supplements: [{ text, at: expect.any(String) }, { text: "按原范围收尾", at: expect.any(String) }] });
    await expect(change({ action: "budget", budget: { codeRounds: 0 } })).rejects.toThrow();
    expect((await change({ action: "end" })).status).toBe("ended");
    expect((await getItem(app, task.itemId)).status).toBe("cancelled");
    await expect(change({ action: "resume" })).rejects.toThrow();
  });

  it("直接确认任务书收回旧草案，结束时收回仍在等回答的跟进问题", async () => {
    const app = await setup(), task = await startLongTask(app, input);
    const round = (await one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id))!;
    await run(app.db, "update runs set status='running' where id=?", round.id);
    await submitSupervisorReport(app, round.id, { stage: "起草", status: "on-track", brief: { doneWhen: ["旧条件"], scope: [], outOfScope: [] },
      goalCheck: [], decisions: [], actions: [], askOwner: [], progress: { done: [], doing: [], next: [] } });
    const draft = (await supervisorState(app, task.id)).briefAsk!;
    const active = await changeLongTask(app, task.id, { action: "brief", brief: { doneWhen: ["新条件"] } });
    expect((await getAsk(app, draft)).status).toBe("cancelled");
    expect((await supervisorState(app, task.id)).briefAsk).toBeUndefined();
    await askFollowAi(app, active);
    const changeAi = (await listAsks(app, { conversationId: task.threadId, status: "pending" })).find(ask => ask.handler === "supervisor-ai")!;
    await changeLongTask(app, task.id, { action: "pause" });
    expect((await getAsk(app, changeAi.id)).status).toBe("pending");
    await changeLongTask(app, task.id, { action: "end" });
    expect((await getAsk(app, changeAi.id)).status).toBe("cancelled");
    expect((await getLongTask(app, task.id)).brief.doneWhen).toEqual(["新条件"]);
  });

  it("结束跟进后，工作者未答的问题和后来提的问题都能由本人处理", async () => {
    const app = await setup(), task = await startLongTask(app, input);
    await confirmLongTaskBrief(app, task.id, { doneWhen: ["核验完成"] });
    const worker = await createRun(app, { userId: task.userId, spaceId: task.spaceId, kind: "agent", title: "核验", input: { longTaskId: task.id } });
    const ask = (question: string) => createWorkerAsk(app, { userId: task.userId, runId: worker.id, question });
    const before = await ask("是否保留示例？");
    expect(await listAsks(app, { runId: worker.id })).toEqual([]);
    await changeLongTask(app, task.id, { action: "end" });
    const after = await ask("是否保留附录？");
    const pending = await listAsks(app, { runId: worker.id, status: "pending" });
    expect(pending.map(a => a.id).sort()).toEqual([before.id, after.id].sort());
    for (const question of pending) expect(question.toName).not.toBe("助手");
  });

  it("暂停后在首版确认卡上修改任务书和预算，继续时沿用确认值", async () => {
    const app = await setup(), task = await startLongTask(app, input);
    const round = (await one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id))!;
    await run(app.db, "update runs set status='running' where id=?", round.id);
    const proposed = { doneWhen: ["两处入口通过"], scope: ["docs"], outOfScope: ["发布"] };
    await submitSupervisorReport(app, round.id, { stage: "起草", status: "on-track", brief: proposed,
      goalCheck: [], decisions: [], actions: [], askOwner: [], progress: { done: [], doing: [], next: [] } });
    const [card] = await listAsks(app, { conversationId: task.threadId, status: "pending" });
    await changeLongTask(app, task.id, { action: "pause" });
    const budget = { hours: 2, codeRounds: 1, dailyWakes: 3 };
    const mustAsk = [...task.brief.mustAsk, "移除旧入口"];
    await answerAsk(app, card.id, { by: task.userId, value: {
      doneWhen: "验收通过", scope: "docs", outOfScope: "发布", constraints: "只改说明", mustAsk: mustAsk.join("\n"), ...budget,
    } });
    const confirmed = { brief: { ...proposed, doneWhen: ["验收通过"], constraints: ["只改说明"], mustAsk }, budget };
    expect(await getLongTask(app, task.id)).toMatchObject({ ...confirmed, confirmedAt: expect.any(String), status: "paused" });
    expect((await getItem(app, task.itemId)).status).toBe("snoozed");
    expect(await changeLongTask(app, task.id, { action: "resume" })).toMatchObject({ ...confirmed, status: "active" });
  });

  it("每轮报告写入同一次运行和事项时间线，完成跟随事项一起关闭", async () => {
    const app = await setup(), task = await startLongTask(app, input);
    const round = (await one<{ id: string }>(app.db, "select id from runs where lane=?", "supervisor:" + task.id))!;
    const active = await confirmLongTaskBrief(app, task.id, { doneWhen: ["验收通过"] });
    await askFollowAi(app, active);
    const [select] = await listAsks(app, { conversationId: task.threadId, status: "pending" });
    const report = reportSchema.parse({ stage: "验收", status: "done", goalCheck: ["通过"], decisions: [{ what: "收尾", why: "已验收" }],
      actions: [], askOwner: [], progress: { done: ["验收"], doing: [], next: [] } });
    await saveLongTaskReport(app, task.id, round.id, report, "两处入口已通过验收");
    expect((await getAsk(app, select.id)).status).toBe("cancelled");
    await expect(askFollowAi(app, await getLongTask(app, task.id))).rejects.toThrow("已结束");
    expect(await getLongTask(app, task.id)).toMatchObject({ status: "done", notes: [{ runId: round.id, decisions: report.decisions }] });
    expect((await getItem(app, task.itemId)).status).toBe("done");
    expect(await itemEvents(app, task.itemId)).toContainEqual(expect.objectContaining({ kind: "supervise", text: "两处入口已通过验收" }));
    expect(await one(app.db, "select json_extract(output,'$.supervisorReport.stage') stage from runs where id=?", round.id)).toEqual({ stage: "验收" });
  });

  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("拉取保留任务书、补充与会话联系，远端运行和待确认卡留在原设备", async () => {
    const local = await setup(), remote = await setup();
    const task = await startLongTask(remote, input);
    await confirmLongTaskBrief(remote, task.id, { doneWhen: ["有测试报告"] });
    await changeLongTask(remote, task.id, { action: "supplement", text: "优先核对异常路径" });
    await run(remote.db, "update long_tasks set state=? where id=?", JSON.stringify({ briefAsk: "remote-card" }), task.id);
    await mergeLibrary(local, remote.home);
    expect(await longTaskInThread(local, task.threadId)).toMatchObject({ id: task.id, itemId: task.itemId, status: "paused",
      brief: { doneWhen: ["有测试报告"] }, supplements: [{ text: "优先核对异常路径" }] });
    expect(await one(local.db, "select state from long_tasks where id=?", task.id)).toEqual({ state: "{}" });
    expect(await one(local.db, "select status from runs where kind='supervise'")).toEqual({ status: "cancelled" });
    expect((await getItem(local, task.itemId)).status).toBe("snoozed");
    expect((await getLongTask(remote, task.id)).status).toBe("active");
  });

  it("HTTP 逐项检查空间权限和发起人，拒绝伪造归属及借用他人会话", async () => {
    const app = await setup();
    await createSpace(app, { id: "team", name: "项目" });
    for (const user of ["editor", "reader", "outside"]) await createUser(app, { id: user, name: user });
    await addMember(app, "team", "editor", "editor");
    await addMember(app, "team", "reader", "reader");
    const parent = await createThread(app, { spaceId: "team", userId: "owner", channel: "web" });
    const tokens = new Map(await seqMap(["editor", "reader", "outside"], async id => [id, await createApiToken(app, id, "test")]));
    const server = await startServer(app, { port: 0, quiet: true });
    const call = (user: string, method: "GET" | "PATCH" | "POST", tail = "", payload?: Record<string, unknown>) =>
      server.inject({ method, url: "/api/long-tasks" + tail, headers: { authorization: "Bearer " + tokens.get(user) }, payload });
    try {
      const create = { space: "team", goal: "检查清单" };
      expect((await call("reader", "POST", "", create)).statusCode).toBe(403);
      expect((await call("editor", "POST", "", { ...create, userId: "owner" })).statusCode).toBe(400);
      expect((await call("editor", "POST", "", { ...create, threadId: parent.id })).statusCode).toBe(403);
      const created = await call("editor", "POST", "", create);
      expect(created.statusCode).toBe(200);
      const task = created.json();
      const id = "/" + task.id;
      expect(task.userId).toBe("editor");
      expect((await call("editor", "GET", "?space=team")).json().tasks).toHaveLength(1);
      expect((await call("editor", "GET", id)).json()).toMatchObject({ id: task.id, progress: { rounds: 0 }, notes: [], timeline: expect.any(Array) });
      expect((await call("outside", "GET", "?space=team")).json().tasks).toEqual([]);
      expect((await call("outside", "GET", id)).statusCode).toBe(404);
      expect((await call("reader", "PATCH", id, { action: "pause" })).statusCode).toBe(403);
      expect((await call("editor", "PATCH", id, { action: "pause", goal: "换目标" })).statusCode).toBe(400);
      expect((await call("editor", "PATCH", id, { action: "pause" })).json().status).toBe("paused");
      await addMember(app, "team", "editor", "reader");
      expect((await call("editor", "PATCH", id, { action: "resume" })).statusCode).toBe(403);
    } finally { await server.close(); }
  });
});

import { createUser } from "../../../../src/core/users.ts";
import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { prepareCard } from "../../../../src/kernel/asks/actions/plan.ts";
import { executeCard } from "../../../../src/kernel/asks/actions/execute.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { answerNotice } from "../../../../src/context/items/notice-actions.ts";
import { nextOf, lineNextDue, submitLineState, decideNext } from "../../../../src/context/items/work/lines.ts";
import { sendToday } from "../../../../src/context/items/today.ts";
import { askDecision } from "../../../../src/loops/mentions/decide.ts";
import type { MentionInfo } from "../../../../src/loops/mentions/channel.ts";
import { itemNotificationCard } from "../../../../src/adapters/channels/lark/cards/notification-cards.ts";

const files = ["评审记录", "集成进展"].map((content, i) => ({ tool: "write_file", args: { path: "project/note" + i, content, mode: "append" } }));
const apps: App[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
const userId = "owner", spaceId = "personal";
const scope = { userId, spaceId, chats: [] };
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.approvals.tools = ["write_file"];
  app.config.approvals.waitSeconds = 0;
  const item = await upsertItem(app, undefined, { title: "项目 A", kind: "line" }, "user");
  const task = await createRun(app, { userId, spaceId, kind: "agent", title: "核实事项", input: { lineState: item.id }, taken: true });
  const ctx: ToolContext = { app, userId, spaceId, spaces: null, tools: null, runId: task.id, role: "assistant", actor: "agent", larkChats: [] };
  const jobs = () => all<{ id: string }>(app.db, "select id from runs where kind='actions-execute' order by created_at");
  const work = async (id: string) => executeCard({ app, run: await getRun(app, id), signal: new AbortController().signal });
  const written = () => all<{ text: string }>(app.db, "select text from sources where title like '%note%' or text like '%评审记录%' or text like '%集成进展%'");
  return { app, item, ctx, jobs, work, written };
}

it("事项操作预查全单，审批只在该卡生效，重放不重复写入", async () => {
  const { app, ctx, item, jobs, work, written } = await setup();
  const post = (operations: unknown[]) => callTool(ctx, "notify", { entity_id: item.id, title: "两项进展", ask: "记下进展吗？", body: "已核实", need: "decide", did: "核对了材料",
    options: [{ label: "写进工作文件", operations }, { label: "不做" }], source_refs: [] });
  expect((await post([files[0], { tool: "missing", args: {} }])).isError).toBe(true);
  expect((await post([{ tool: "write_file", args: { path: "漏了正文" } }])).isError).toBe(true);
  const result = await post(files);
  expect(result.isError, result.text).toBe(false);
  const n = (await one<{ id: string; context: string }>(app.db, "select id,context from notifications order by rowid desc limit 1"))!;
  const preview = JSON.stringify(await itemNotificationCard(app, { ...JSON.parse(n.context), id: n.id, userId, title: "两项进展", body: "已核实" }));
  expect(preview).toContain("评审记录");
  expect(preview).toContain("集成进展");
  expect(await written()).toHaveLength(0);
  await expect(answerNotice(app, n.id, item.id, { option: 0, reviewed: "n_old" }, userId)).rejects.toThrow();
  const select = () => answerNotice(app, n.id, item.id, { option: 0, reviewed: n.id }, userId);
  const { runId } = await select();
  await expect(select()).rejects.toThrow();
  expect(await jobs()).toHaveLength(1);
  const out = await work(runId!);
  expect(out.completed, out.summary).toBe(2);
  expect((await work(runId!)).repeated).toBe(true);
  expect(await written()).toHaveLength(2);
  expect(await listAsks(app, { runId: runId! })).toHaveLength(0);
  expect((await callTool(ctx, "write_file", files[0].args)).text).toContain("批准");
});

it.each(["ask_user", "suggest_next"])("%s 只确认选中分支，拒绝补充改参或换人", async name => {
  const { app, ctx, jobs, work, written } = await setup();
  const res = await callTool(ctx, name, { question: "记录哪一条进展？", options: files.map(f => ({ label: f.args.content, operations: [f] })) });
  expect(res.isError, res.text).toBe(false);
  const [ask] = await listAsks(app, { runId: ctx.runId! });
  expect(ask.question).toContain("write_file");
  await expect(answerAsk(app, ask.id, { choice: 1, by: "visitor" })).rejects.toThrow();
  await expect(answerAsk(app, ask.id, { choice: 1, text: "换个文件", by: userId })).rejects.toThrow("补充");
  expect(await jobs()).toHaveLength(0);
  await answerAsk(app, ask.id, { choice: 1, by: userId });
  const out = await work((await jobs())[0].id);
  expect(out.completed, out.summary).toBe(1);
  expect((await written())[0].text).toContain("集成进展");
  expect((await getAsk(app, ask.id)).result).toBeTruthy();
});

it("有人找你和快速处理的决定用同一份审批，规则在批准后改变整批停下", async () => {
  const { app, ctx, jobs, work, written } = await setup();
  const m: MentionInfo = { from: ctx.runId!, chatId: "oc_demo", chatName: "项目 A", chatKind: "group", topicId: null,
    messageIds: ["om_demo"], lastMessageId: "om_demo", senderId: null, senderName: "小王", refs: [], reply: "draft", urgency: "normal", what: "进展" };
  const ask = await askDecision(app, ctx.runId!, m, { title: "记录吗", question: "记下吗？", body: "新进展", options: [{ label: "记录", operations: files }, { label: "不用" }] });
  expect(ask.ui?.body).toContain("集成进展");
  await answerAsk(app, ask.id, { choice: 0, by: userId });
  app.config.security.operationRules = [{ id: "new", revision: 1, action: "deny", enabled: true, match: { kind: "tool", name: "write_file" } }];
  const out = await work((await jobs())[0].id);
  expect(out.completed).toBe(0);
  expect(await written()).toHaveLength(0);
});

it.each(["today", "line"])("工作线操作不会自动执行，%s 只做已选的一步", async kind => {
  const { app, item, ctx, jobs, work, written } = await setup();
  await submitLineState(app, ctx.runId!, { now: "已准备", next: files.map(f => ({ kind: "read", text: f.args.content, operations: [f] })) });
  expect(await jobs()).toHaveLength(0);
  const steps = await nextOf(app, item.id);
  expect(steps.map(s => s.status)).toEqual(["open", "open"]);
  await expect(decideNext(app, steps[0].id, "doing", userId, "agent")).rejects.toThrow();
  const at = new Date(Date.now() + 86400_000);
  app.config.notify.laterTimes = ["00:00"];
  const ask = (kind === "today" ? await sendToday(app, at, userId) : await lineNextDue(app, at, userId))!;
  expect(ask.question).toContain("write_file");
  await answerAsk(app, ask.id, { by: userId, value: { [(kind === "today" ? "n_" : "") + steps[0].id]: "就这么做" } });
  expect(await jobs()).toHaveLength(1);
  const out = await work((await jobs())[0].id);
  expect(out.completed, out.summary).toBe(1);
  expect(await written()).toHaveLength(1);
});

it("拒绝越界、不支持的工具和重复操作，同人审批规则只授权这一次", async () => {
  const { app, ctx, jobs, work } = await setup();
  await expect(prepareCard(app, scope, [{ tool: "write_file", args: { ...files[0].args, space: "other" } }])).rejects.toThrow("空间");
  await expect(prepareCard(app, scope, [{ tool: "act_as", args: { user: "someone" } }])).rejects.toThrow();
  await expect(prepareCard(app, scope, [files[0], files[0]])).rejects.toThrow("重复");
  app.config.security.operationRules = [{ id: "check", revision: 1, enabled: true, action: "approve", match: { kind: "tool", name: "write_file" }, approval: { waitSeconds: 0 } }];
  const res = await callTool(ctx, "ask_user", { question: "记录进展吗？", options: [{ label: "记录", operations: files }] });
  expect(res.isError, res.text).toBe(false);
  const [ask] = await listAsks(app, { runId: ctx.runId! });
  await answerAsk(app, ask.id, { choice: 0, by: userId });
  const out = await work((await jobs())[0].id);
  expect(out.completed, out.summary).toBe(2);
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
});

it("只选调查不授予写操作，查清后的通知须另行确认", async () => {
  const { app, ctx, jobs, work } = await setup();
  const task = await createRun(app, { userId, spaceId, kind: "agent", title: "调查下一步", input: { lineNext: "nx_check" }, taken: true });
  const out = await callTool({ ...ctx, runId: task.id }, "notify", { title: "调查结论", body: "项目 A 已通过评审" });
  expect(out.isError, out.text).toBe(false);
  const [ask] = await listAsks(app, { runId: task.id });
  expect(ask.question).toContain("项目 A 已通过评审");
  const sent = () => all(app.db, "select id from notifications where title='调查结论'");
  expect(await sent()).toHaveLength(0);
  await answerAsk(app, ask.id, { by: userId, choice: 0 });
  const done = await work((await jobs())[0].id);
  expect(done.completed, done.summary).toBe(1);
  expect(await sent()).toHaveLength(1);
});

it("只接受原卡上的精确参数，过期和换参都不能执行", async () => {
  const { app, ctx, jobs, written } = await setup();
  const out = await callTool(ctx, "notify", { title: "项目 A", body: "记录吗？", options: [{ label: "记录", operations: files }] });
  expect(out.isError, out.text).toBe(false);
  const [ask] = await listAsks(app, { runId: ctx.runId! });
  await expect(answerAsk(app, ask.id, { by: userId, choice: 0, viaMessage: true })).rejects.toThrow("卡片");
  await answerAsk(app, ask.id, { by: userId, choice: 0 });
  const job = await getRun(app, (await jobs())[0].id);
  const plan = job.input.plan as Awaited<ReturnType<typeof prepareCard>>;
  const { checkPlan } = await import("../../../../src/kernel/asks/actions/plan.ts");
  expect(() => checkPlan({ ...plan, expires: 1 }, userId)).toThrow("过期");
  plan.calls[0].args.content = "换掉了";
  await expect(executeCard({ app, run: job, signal: new AbortController().signal })).rejects.toThrow("不匹配");
  expect(await written()).toHaveLength(0);
});

it("规则指定其他审批人，原卡不能代批或提前算完成", async () => {
  const { app, ctx, jobs, work, written } = await setup();
  await createUser(app, { id: "reviewer", name: "小林" });
  app.config.security.operationRules = [{ id: "review", revision: 1, enabled: true, action: "approve", match: { kind: "tool", name: "write_file" }, approval: { approver: "user:reviewer", waitSeconds: 0 } }];
  const res = await callTool(ctx, "ask_user", { question: "记录吗？", options: [{ label: "记录", operations: files.slice(0, 1) }] });
  expect(res.isError, res.text).toBe(false);
  const [ask] = await listAsks(app, { runId: ctx.runId! });
  expect(ask.question).toContain("指定的审批人");
  await answerAsk(app, ask.id, { by: userId, choice: 0 });
  const job = (await jobs())[0];
  const out = await work(job.id);
  expect(out.completed, out.summary).toBe(0);
  expect(await written()).toHaveLength(0);
  expect(await listAsks(app, { runId: job.id, status: "pending" })).toMatchObject([{ userId: "reviewer", tool: "write_file" }]);
});

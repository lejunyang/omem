import { afterEach, expect, it, vi } from "vitest";
import { answerAsk, createAsk, getAsk, listAsks, settleAsks, showSuggestions, LARK_SUGGESTION_FALLBACK_MS } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { withBot } from "../../../src/adapters/channels/lark/bot-context.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { registerLarkAsks } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { interactionForMessage, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { confirmRule } from "../../../src/loops/rules/confirmation.ts";
import { getRule, listRules, saveRule } from "../../../src/loops/rules/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { rested, testApp, testLarkConfig } from "../../helpers.ts";

let registered = false;
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setLarkClient(null); vi.useRealTimers(); for (const app of apps.splice(0)) app.db.close(); });
async function fixture() {
  const app = await testApp(); apps.push(app);
  app.config.notify.quietStart = app.config.notify.quietEnd;
  testLarkConfig(app).ownerOpenId = "ou_owner";
  if (!registered) { registerLarkAsks(app, () => "ou_owner"); registered = true; }
  const thread = await createThread(app, { channel: "lark", key: "oc_test", spaceId: "personal", userId: "owner" });
  const task = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "创建规则", input: { conversationId: thread.id } });
  const ctx = { app, runId: task.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", role: "assistant" };
  return { app, thread, task, ctx };
}
const ruleInput = { name: "退款提醒", description: "群里提到退款时通知本人", enabled: false, trigger: { event: "message" as const }, conditions: { field: "message.text" as const, op: "contains" as const, value: "退款" }, judge: "code" as const, actions: [{ type: "notify" as const }] };
function findButton(value: any, name: string): any {
  if (!value || typeof value !== "object") return;
  if (value.tag === "button" && value.name.startsWith(name)) return value;
  for (const child of Object.values(value)) { const found = Array.isArray(child) ? child.map((v) => findButton(v, name)).find(Boolean) : findButton(child, name); if (found) return found; }
}
function client(create: (card: any) => Promise<any>) {
  setLarkClient({ im: { message: { create: async (args: any) => create(JSON.parse(args.data.content)), patch: async () => ({ code: 0 }) } } });
}

it("sends document approvals from a group or scheduled task privately to the owner", async () => {
  const { app, task } = await fixture();
  const recipients: string[] = [];
  setLarkClient({ im: { message: {
    create: async ({ data }: any) => { recipients.push(data.receive_id); return { code: 0, data: { message_id: `om_private_${recipients.length}` } }; },
    patch: async () => ({ code: 0 }),
    reply: async () => { throw new Error("审批不应回复到群里"); },
  } } });
  for (const runId of [task.id, null]) {
    const ask = await createAsk(app, { userId: "owner", runId, kind: "approval", tool: "lark_doc_authorize", question: "批准周会节点下的复制？" });
    await expect.poll(() => recipients.length).toBe(runId ? 1 : 2);
    expect(recipients.at(-1)).toBe("ou_owner");
    const interaction = (await one<{ chat_id: string | null; allowed: string }>(app.db, "select chat_id, allowed from card_interactions where json_extract(payload, '$.askId') = ?", ask.id))!;
    expect(interaction.chat_id).toBeNull();
    expect(JSON.parse(interaction.allowed)).toEqual(["ou_owner"]);
    await answerAsk(app, ask.id, { approved: false, by: "owner" });
  }
});

it("saves a disabled rule, then commits its enable button before acknowledging without starting AI", async () => {
  const { app, ctx, task } = await fixture();
  const saved = await callTool(ctx, "save_rule", { description: ruleInput.description, rule: ruleInput });
  expect(saved.isError).toBeFalsy();
  const rule = (await listRules(app))[0];
  const ask = (await listAsks(app, { runId: task.id }))[0];
  expect(ask).toMatchObject({ handler: "rule-enable", status: "pending", shownAt: null });
  expect(rule.enabled).toBe(false);
  await callTool(ctx, "suggest_next", { options: ["启用规则"] });
  expect(await listAsks(app, { runId: task.id })).toHaveLength(1);
  let posted: any;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  client(async (card) => { posted = card; await waiting; return { code: 0, data: { message_id: "om_confirm" } }; });
  const showing = showSuggestions(app, task.id);
  await expect.poll(() => !!posted).toBe(true);
  expect(await interactionForMessage(app, "om_confirm")).toBeNull();
  const button = findButton(posted, "opt_0");
  const event = { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_confirm", open_chat_id: "oc_test" }, action: { value: button.behaviors[0].value } };
  const forged = await handleCardAction(app, { ...event, context: { ...event.context, open_chat_id: "oc_other" } });
  expect(forged.toast.type).toBe("warning");
  expect((await handleCardAction(app, { ...event, operator: { open_id: "ou_other" } })).toast.type).toBe("warning");
  expect((await withBot("other", () => handleCardAction(app, event))).toast.type).toBe("warning");
  expect((await getRule(app, rule.id)).enabled).toBe(false);
  const result = await handleCardAction(app, event);
  expect(result.toast.content).toContain("已启用");
  expect(JSON.stringify(result.card)).not.toContain("已选");
  expect((await getRule(app, rule.id)).enabled).toBe(true);
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", consumed: true, result: expect.stringContaining("已启用") });
  expect(await all(app.db, "select id from runs")).toHaveLength(1);
  release(); await showing;
  expect((await handleCardAction(app, event)).toast.content).toBe("已经处理过了");
});

it.each(["default", "create", "update"] as const)("requires the owner's private confirmation for a member's rule (%s)", async mode => {
  const { app } = await fixture();
  const member = await createUser(app, { id: "member-a", name: "示例成员" });
  const spaceId = "project-a";
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await addMember(app, spaceId, member.id, "editor");
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'rules.edit','global','','allow',current_timestamp,'owner',current_timestamp)", member.id);
  const thread = await createThread(app, { channel: "lark", key: "oc_member", settings: { group: false }, spaceId, userId: member.id });
  const task = await createRun(app, { kind: "ask", title: "保存普通通知规则", spaceId, userId: member.id, input: { conversationId: thread.id, userId: member.id } });
  const ctx = { app, runId: task.id, spaceId, spaces: [spaceId], writable: [spaceId], tools: null, actor: "agent" as const, userId: member.id, role: "assistant" };
  const recipients: string[] = [];
  setLarkClient({ im: { message: {
    create: async ({ data }: any) => { recipients.push(data.receive_id); return { code: 0, data: { message_id: "om_rule_owner" } }; },
    patch: async () => ({ code: 0 }),
  } } });

  const existing = mode === "update" ? await saveRule(app, { ...ruleInput, spaceId }) : undefined;
  const result = await callTool(ctx, "save_rule", {
    id: existing?.id, enabled: mode === "default" ? undefined : true,
    description: mode === "default" ? "退款时提醒" : "退款时提醒，现在就启用",
    rule: { name: "退款提醒", conditions: ruleInput.conditions, actions: ruleInput.actions },
  });
  expect(result.isError, result.text).toBe(false);
  const [rule] = await listRules(app);
  if (existing) expect(rule.id).toBe(existing.id);
  expect(result.text).toContain("未启用");
  expect(rule.enabled).toBe(false);
  expect(rule.conversationId).toBeFalsy();
  await showSuggestions(app, task.id);
  expect(recipients).toEqual(["ou_owner"]);
  const [ask] = await listAsks(app, { runId: task.id });
  expect(ask).toMatchObject({ userId: "owner", conversationId: null, handler: "rule-enable" });
  expect(await interactionForMessage(app, "om_rule_owner")).toMatchObject({ allowed: ["ou_owner"], chatId: null, conversationId: null });
  expect(result.text).toContain("由系统主人确认启用");
  await expect(answerAsk(app, ask.id, { choice: 0, by: member.id })).rejects.toThrow("只有本人");
  expect((await getRule(app, rule.id)).enabled).toBe(false);
  await answerAsk(app, ask.id, { choice: 0, by: "owner" });
  expect((await getRule(app, rule.id)).enabled).toBe(true);
  if (mode === "update") {
    const external = { ...ctx, runId: null };
    const edit = { id: rule.id, description: "退款时提醒", rule: { name: "新提醒名" } };
    expect((await callTool(external, "save_rule", edit)).text).toContain("已启用");
    expect((await callTool(external, "save_rule", { ...edit, enabled: false })).text).toContain("未启用");
    const pending = await callTool(external, "save_rule", { ...edit, enabled: true });
    expect(pending.text).toContain("由系统主人确认启用");
    expect((await getRule(app, rule.id)).enabled).toBe(false);
  }
});

it("成员网页新建和重新启用定时规则时，只有主人确认当前版本才启用调度", async () => {
  const { app } = await fixture();
  const member = await createUser(app, { id: "rule-editor", name: "规则编辑者" });
  const headers = { authorization: `Bearer ${await createApiToken(app, member.id, "test")}` };
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'rules.edit','global','','allow',current_timestamp,'owner',current_timestamp)", member.id);
  const recipients: string[] = [];
  setLarkClient({ im: { message: {
    create: async ({ data }: any) => { recipients.push(data.receive_id); return { code: 0, data: { message_id: `om_web_${recipients.length}` } }; },
    patch: async () => ({ code: 0 }),
  } } });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const payload = { ...ruleInput, enabled: true, trigger: { event: "schedule", cron: "0 9 * * *" } };
    const created = await server.inject({ method: "POST", url: "/api/rules", headers, payload });
    expect(created.statusCode).toBe(200);
    const { id, enabled } = created.json();
    expect(enabled).toBe(false);
    const scheduleEnabled = async () => (await one<{ enabled: number }>(app.db, "select enabled from schedules where id=?", `rule:${id}`))?.enabled;
    expect((await getRule(app, id)).enabled).toBe(false);
    expect(await scheduleEnabled()).toBe(0);
    const [first] = await listAsks(app, { status: "pending" });
    expect(first).toMatchObject({ userId: "owner", conversationId: null, runId: null, handler: "rule-enable" });
    await expect.poll(() => recipients).toEqual(["ou_owner"]);

    const updated = await server.inject({ method: "PUT", url: `/api/rules/${id}`, headers, payload: { ...payload, name: "修改后的提醒" } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id, enabled: false, name: "修改后的提醒" });
    expect((await getAsk(app, first.id)).status).toBe("cancelled");
    const pending = await listAsks(app, { status: "pending" });
    expect(pending).toHaveLength(1);
    const [current] = pending;
    expect(current).toMatchObject({ userId: "owner", conversationId: null, handler: "rule-enable", question: expect.stringContaining("修改后的提醒") });
    await expect.poll(() => recipients).toEqual(["ou_owner", "ou_owner"]);
    await expect(answerAsk(app, current.id, { choice: 0, by: member.id })).rejects.toThrow("只有本人");
    expect((await getRule(app, id)).enabled).toBe(false);
    expect(await scheduleEnabled()).toBe(0);
    await answerAsk(app, current.id, { choice: 0, by: "owner" });
    expect((await getRule(app, id)).enabled).toBe(true);
    expect(await scheduleEnabled()).toBe(1);
  } finally {
    await server.close();
  }
});

it("allows the owner to enable a notification rule immediately", async () => {
  const { app, ctx, task } = await fixture();
  const result = await callTool(ctx, "save_rule", { description: ruleInput.description, rule: ruleInput, enabled: true });
  expect(result.isError, result.text).toBe(false);
  expect((await listRules(app))[0].enabled).toBe(true);
  expect(await listAsks(app, { runId: task.id })).toHaveLength(0);
});

const scheduledNotice = { ...ruleInput, trigger: { event: "schedule" as const, cron: "0 9 * * *" }, conditions: null };

async function expectScheduledNoticeEnabled(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  expect((await getRule(app, id)).enabled).toBe(true);
  expect(await one(app.db, "select enabled from schedules where id=?", `rule:${id}`)).toEqual({ enabled: 1 });
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
}

it.each(["POST", "PUT"] as const)("其他 owner 在网页保存启用的定时通知规则（%s）", async method => {
  const { app } = await fixture();
  const owner = await createUser(app, { id: "other-owner", name: "项目负责人", role: "owner" });
  const headers = { authorization: `Bearer ${await createApiToken(app, owner.id, "test")}` };
  const existing = method === "PUT" ? await saveRule(app, scheduledNotice) : undefined;
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const response = await server.inject({
      method, headers, url: existing ? `/api/rules/${existing.id}` : "/api/rules",
      payload: { ...scheduledNotice, enabled: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().enabled).toBe(true);
    await expectScheduledNoticeEnabled(app, existing?.id ?? response.json().id);
  } finally {
    await server.close();
  }
});

it.each(["新建", "重新启用"])("其他 owner 在助手会话中%s定时通知规则", async mode => {
  const { app } = await fixture();
  const owner = await createUser(app, { id: "other-owner", name: "项目负责人", role: "owner" });
  const spaceId = "project-a";
  await createSpace(app, { id: spaceId, name: "项目 A" });
  const thread = await createThread(app, { channel: "web", key: "rule-chat", userId: owner.id, spaceId });
  const task = await createRun(app, { kind: "ask", title: "启用提醒", userId: owner.id, spaceId, input: { conversationId: thread.id } });
  const ctx = { app, runId: task.id, userId: owner.id, spaceId, spaces: [spaceId], tools: null, actor: "agent" as const, role: "assistant" };
  const existing = mode === "重新启用" ? await saveRule(app, { ...scheduledNotice, spaceId }) : undefined;
  const result = await callTool(ctx, "save_rule", { id: existing?.id, description: "每天九点提醒", rule: scheduledNotice, enabled: true });
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toContain("已启用");
  await expectScheduledNoticeEnabled(app, existing?.id ?? (await listRules(app))[0].id);
});

it("also accepts a form button clicked before the send response, with its typed answer", async () => {
  const { app, thread, task } = await fixture();
  let posted: any;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  client(async (card) => { posted = card; await waiting; return { code: 0, data: { message_id: "om_form" } }; });
  const ask = await createAsk(app, { userId: "owner", runId: task.id, conversationId: thread.id, question: "哪天？", options: [{ label: "周四" }] });
  await expect.poll(() => !!posted).toBe(true);
  const button = findButton(posted, "opt_0");
  const result = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_form", open_chat_id: "oc_test" }, action: { name: button.name, form_value: { text: "下午" } } });
  expect(result.toast.content).toBe("已回答");
  expect((await getAsk(app, ask.id)).answer).toBe("周四：下午");
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await expect.poll(async () => (await interactionForMessage(app, "om_form"))?.status).toBe("done");
});

it("does not show Feishu confirmations on a timer while the answer has not been delivered", async () => {
  vi.useFakeTimers();
  const { app, ctx, task } = await fixture();
  let posts = 0;
  client(async () => { posts++; return { code: 0, data: { message_id: "om_order" } }; });
  await callTool(ctx, "save_rule", { description: ruleInput.description, rule: ruleInput });
  await settleAsks(app, task.id);
  await vi.advanceTimersByTimeAsync(8000);
  expect(posts).toBe(0);
  await showSuggestions(app, task.id);
  expect(posts).toBe(1);
  // Shown once: the late fallback finds nothing left to show.
  await vi.advanceTimersByTimeAsync(LARK_SUGGESTION_FALLBACK_MS);
  await rested();
  expect(posts).toBe(1);
});

it("still shows a Feishu confirmation when the reply itself never went out", async () => {
  vi.useFakeTimers();
  const { app, ctx, task } = await fixture();
  let posts = 0;
  client(async () => { posts++; return { code: 0, data: { message_id: "om_late" } }; });
  await callTool(ctx, "save_rule", { description: ruleInput.description, rule: ruleInput });
  await settleAsks(app, task.id);
  await vi.advanceTimersByTimeAsync(LARK_SUGGESTION_FALLBACK_MS - 1000);
  expect(posts).toBe(0);
  await vi.advanceTimersByTimeAsync(2000);
  await rested();
  expect(posts).toBe(1);
});

it("rejects an edited rule without consuming its confirmation and updates schedule state immediately", async () => {
  const { app, thread, task } = await fixture();
  const rule = await saveRule(app, { ...ruleInput, trigger: { event: "schedule", cron: "0 9 * * *" } });
  const ask = (await confirmRule(app, rule, task.id, thread.id))!;
  await saveRule(app, { ...rule, temporary: undefined, name: "已修改的提醒" });
  await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("规则已修改");
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  expect((await getRule(app, rule.id)).enabled).toBe(false);
  const current = (await confirmRule(app, await getRule(app, rule.id), task.id, thread.id))!;
  expect((await getAsk(app, ask.id)).status).toBe("cancelled");
  await expect(answerAsk(app, current.id, { choice: 0, by: "someone-else" })).rejects.toThrow("只有本人");
  const done = await answerAsk(app, current.id, { choice: 0, by: "owner", deferEffects: true });
  expect(done.result).toContain("已启用");
  expect((await one<{ enabled: number }>(app.db, "select enabled from schedules where id = ?", `rule:${rule.id}`))?.enabled).toBe(1);
});

it("keeps a declined rule disabled without turning the decision into another agent request", async () => {
  const { app, thread, task } = await fixture();
  const rule = await saveRule(app, ruleInput);
  const ask = (await confirmRule(app, rule, task.id, thread.id))!;
  const done = await answerAsk(app, ask.id, { choice: 1, by: "owner" });
  expect(done.result).toContain("保持停用");
  expect((await getRule(app, rule.id)).enabled).toBe(false);
  expect(await all(app.db, "select id from runs")).toHaveLength(1);
});

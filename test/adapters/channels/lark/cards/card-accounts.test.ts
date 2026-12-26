import { seqMap } from "../../../../../src/core/seq.ts";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../../src/main.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { addMember, createUser, removeMember, updateUser } from "../../../../../src/core/users.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { createRun, getRun, __testHandlers, type Run } from "../../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../../src/kernel/agent/run/runner.ts";
import { saveRule } from "../../../../../src/loops/rules/store.ts";
import { createThread, threadMessages } from "../../../../../src/kernel/agent/session/threads.ts";
import { receive } from "../../../../../src/kernel/agent/session/inbox.ts";
import { claimSteering } from "../../../../../src/loops/chat/steer.ts";
import { assignRun, releaseAssignment, runSubjects, runUser } from "../../../../../src/kernel/identity/run-subjects.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { recordInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const project = "shop";
const operator = "ou_owner";
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function fixture() {
  const app = await testApp();
  apps.push(app);
  testLarkConfig(app).ownerOpenId = operator;
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: project, name: "示例商城" });
  await addMember(app, project, member, "editor");
  async function card(first: Run, conversationId: string | null = null) {
    const messageId = `om_${first.id}`;
    const id = await recordInteraction(app, {
      messageId, chatId: "oc_shop", conversationId, runId: first.id, purpose: "agent", allowed: [operator], payload: {},
    });
    const click = () => handleCardAction(app, { operator: { open_id: operator }, context: { open_message_id: messageId, open_chat_id: "oc_shop" },
      action: { tag: "button", value: { choice: "核对" } } });
    const handled = () => one(app.db, "select handled_by from card_interactions where id=?", id);
    const next = async () => seqMap(await all<{ id: string }>(app.db, "select id from runs where id!=?", first.id), r => getRun(app, r.id));
    return { id, click, handled, next };
  }
  const agent = (extra: Record<string, unknown> = {}, userId = member) => createRun(app, {
    kind: "agent", userId, spaceId: project, title: "核对", lane: "shop",
    input: { spec: "assistant", task: "核对退款进度", spaces: [project],
      assistantScope: { userId, spaces: [project], readScope: [project], denyTools: ["notify"], lark: { chats: ["oc_shop"] } }, ...extra },
  });
  const conversation = async () => {
    const thread = await createThread(app, { spaceId: project, channel: "lark", key: "oc_shop", userId: member });
    const first = await createRun(app, { kind: "ask", userId: member, spaceId: project, title: "原来的问题", input: { userId: member, conversationId: thread.id } });
    await run(app.db, "update runs set status='done' where id=?", first.id);
    return { ...await card(first, thread.id), first, thread };
  };
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, agent, card, conversation, handle };
}

it("本人点成员的任务卡，操作记给本人，后续运行、会话和工具范围仍属于成员", async () => {
  const { app, agent, card } = await fixture();
  const first = await agent();
  const { click, handled, next } = await card(first);
  expect((await click()).toast.content).toContain("接着处理");
  expect(await handled()).toEqual({ handled_by: operator });
  expect(await next()).toHaveLength(1);
  const [continued] = await next();
  expect(await runUser(app, continued.id)).toBe(member);
  expect(await runSubjects(app, continued.id)).toEqual({ beneficiaryId: member, identityId: member, payerId: null });
  expect(continued.input).toMatchObject({ resumeFromRun: first.id, spaces: [project], assistantScope: first.input.assistantScope });
  expect(continued.spaceId).toBe(project);
});

it("成员会话里的操作回到发卡的用户，代点的人只作为发言人记录", async () => {
  const { app, conversation } = await fixture();
  const { click, handled, next, thread } = await conversation();
  expect((await click()).toast.type).toBe("info");
  await expect.poll(async () => (await next()).length).toBe(1);
  expect(await runUser(app, (await next())[0].id)).toBe(member);
  expect((await next())[0].input.userId).toBe(member);
  expect((await threadMessages(app, thread.id)).at(-1)?.meta.speaker).toBeTruthy();
  expect(await handled()).toEqual({ handled_by: operator });
});

it("撤销项目权限后，不能通过任务卡或会话卡继续，卡片也不记作处理过", async () => {
  const { app, agent, card, conversation } = await fixture();
  const job = await card(await agent());
  const chat = await conversation();
  await removeMember(app, project, member);
  for (const c of [job, chat]) {
    expect((await c.click()).toast.type).toBe("error");
    expect(await c.handled()).toEqual({ handled_by: null });
  }
  expect(await threadMessages(app, chat.thread.id)).toHaveLength(0);
  expect(await all(app.db, "select id from runs")).toHaveLength(2);
});

it("停用用户或原助手的账号不符时，不让代点人接管", async () => {
  const { app, agent, card } = await fixture();
  const bad = await card(await agent({ assistantScope: { userId: "owner" } }));
  expect((await bad.click()).toast.type).toBe("error");
  const pending = await card(await agent());
  await updateUser(app, member, { status: "pending" });
  expect((await pending.click()).toast.type).toBe("error");
  expect(await all(app.db, "select id from runs")).toHaveLength(2);
});

it("历史借用记录不能恢复登录，也不能让任务带着借用期间的会话回到本人", async () => {
  const { app, agent, card } = await fixture();
  const first = await agent({}, "owner");
  const { click, next } = await card(first);
  await assignRun(app, first.id, member, true);
  releaseAssignment(first.id);
  expect((await click()).toast.type).toBe("error");
  expect(await next()).toHaveLength(0);
});

it("卡片关联了别的会话时不代发消息", async () => {
  const { app, conversation } = await fixture();
  const { click, first, thread } = await conversation();
  await run(app.db, "update runs set input=? where id=?", JSON.stringify({ ...first.input, conversationId: "other" }), first.id);
  expect((await click()).toast.type).toBe("error");
  expect(await threadMessages(app, thread.id)).toHaveLength(0);
});

it("在借用成员登录时发的卡，切回原账号后不能重新授权", async () => {
  const { app, agent, card } = await fixture();
  const first = await agent({}, "owner");
  await assignRun(app, first.id, member);
  const { click, next } = await card(first);
  await assignRun(app, first.id, null);
  expect((await click()).toast.type).toBe("error");
  expect(await next()).toHaveLength(0);
});

it("会话卡不可合并进其他轮次，排队后撤权也不能接着处理", async () => {
  const { app, conversation, handle } = await fixture();
  const { click, next, thread, first } = await conversation();
  const ordinary = await receive(app, { conversationId: thread.id, userId: member, text: "查询其他进度", meta: { separate: true } });
  expect((await click()).toast.type).toBe("info");
  await expect.poll(async () => (await next()).length).toBe(2);
  const continued = (await next()).find(r => r.input.cardTurnOf === first.id)!;
  expect(continued.id).not.toBe(ordinary.runId);
  await run(app.db, "update runs set status='running' where id=?", ordinary.runId);
  expect(await claimSteering(app, ordinary.runId!)).toBeNull();
  await run(app.db, "update runs set status='done' where id=?", ordinary.runId);
  const after = await receive(app, { conversationId: thread.id, userId: member, text: "再问一件事", meta: { separate: true } });
  expect(after.runId).not.toBe(continued.id);
  await run(app.db, "update runs set status='running' where id=?", continued.id);
  expect(await claimSteering(app, continued.id)).toBeNull();
  await removeMember(app, project, member);
  await expect(handle(continued)).rejects.toThrow("授权已变化");
});

it("旧卡未记发卡账号时按原运行找成员，新卡换了账号或空间就拒绝", async () => {
  const { app, agent, card } = await fixture();
  const old = await card(await agent());
  await run(app.db, "update card_interactions set payload='{}' where id=?", old.id);
  await old.click();
  expect(await runUser(app, (await old.next())[0].id)).toBe(member);
  const first = await agent();
  const changed = await card(first);
  await run(app.db, "update runs set user_id='owner',identity_id='owner',beneficiary_id='owner',input=? where id=?",
    JSON.stringify({ spec: "assistant", task: "旧任务" }), first.id);
  expect((await changed.click()).toast.type).toBe("error");
});

it("点过卡片再撤权，执行时也不会把旧会话交给模型", async () => {
  const { app, agent, card, handle } = await fixture();
  const { click, next } = await card(await agent());
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("不应调用模型"));
  await click();
  const [continued] = await next();
  await removeMember(app, project, member);
  await expect(handle(continued)).rejects.toThrow("授权已变化");
  expect(model).not.toHaveBeenCalled();
});

it("后来加入的项目不进旧卡，角色复用原会话时保留原读范围", async () => {
  const { app, agent, card, handle } = await fixture();
  const first = await agent();
  await run(app.db, "update runs set status='done',output=? where id=?", JSON.stringify({ sessionId: "original" }), first.id);
  const { click, next } = await card(first);
  await createSpace(app, { id: "later", name: "项目 B" });
  await addMember(app, "later", member, "editor");
  await click();
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("已核对参数"));
  await expect(handle((await next())[0])).rejects.toThrow("已核对参数");
  const firstCall = model.mock.calls[0][1];
  expect(firstCall).toMatchObject({ userId: member, readScope: [project], resumeSessionId: "original" });
  expect(model.mock.calls.every(([, opt]) => opt.readScope?.length === 1 && opt.readScope[0] === project)).toBe(true);
});

it("成员接手规则后点卡续办，不能取回本人的规则正文、临时工具或切换账号的权限", async () => {
  const { app, agent, card } = await fixture();
  const rule = await saveRule(app, {
    name: "项目 A", description: "仅交办人能看到的原话", enabled: false, trigger: { event: "message" }, judge: "code",
    conditions: { field: "message.text", op: "contains", value: "核对" },
    actions: [{ type: "agent", spec: "assistant", reply: "auto", task: "只给原任务的说明", fullAccess: true }],
  }, "user", "owner");
  const { click, next } = await card(await agent({
    rule: { id: rule.id, name: rule.name, runAs: ["other"] }, handoff: { from: "assistant" },
    fullAccess: true, extraTools: ["notify"],
  }));
  expect((await click()).toast.type).toBe("info");
  const { input } = (await next())[0];
  expect(input.task).toContain("核对退款进度");
  expect(input.task).not.toContain("仅交办人能看到的原话");
  expect(input.task).not.toContain("只给原任务的说明");
  expect(input.rule).toEqual({ id: rule.id, name: rule.name });
  expect(input.extraTools).toBeUndefined();
  expect(input.fullAccess).toBeUndefined();
});

import { seqMap } from "../../../../src/core/seq.ts";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askAsGuest } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { one, run, dbLater } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { requireGuestSpec, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, addRunEvent, flushRunText, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { guestSession } from "../../../../src/kernel/agent/session/guest.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { takeSteering } from "../../../../src/loops/chat/steer.ts";
import { queueRuleSupplement } from "../../../../src/loops/rules/actions.ts";
import { dispatchRuleEvent } from "../../../../src/loops/rules/engine.ts";
import { listFirings, saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const ask = {
  chatId: "oc_demo", chatType: "group" as const, chatName: "项目 A 答疑", senderId: "ou_demo", senderName: "小王",
  fromApp: false, guestSpec: "duty", groupSpace: "project-a", messageId: "om_1", text: "部署文档在哪？", topicId: "topic-a",
};
const joined = (users?: number): RuleEvent => ({
  kind: "member-added", key: "lark:member-added:test", via: "bot", at: new Date().toISOString(),
  chat: { id: ask.chatId, name: ask.chatName, kind: "group", event: "member-added", users },
  member: { name: "小林", kind: "user" },
});
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: ask.groupSpace, name: "项目 A", kind: "project" });
  testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).guests.perHour = 50;
  saveAgentSpec(app, { name: ask.guestSpec, description: "答疑助手", prompt: "查资料答疑。", tools: ["search"], guest: {} }, "user");
});
afterEach(() => {
  setLarkClient(null);
  app.db.close();
});

async function guestTurn() {
  const r = (await askAsGuest(app, ask))!;
  const resume = () => guestSession(app, r.lane!, ask.senderId, "owner", requireGuestSpec(app, ask.guestSpec), [ask.groupSpace]);
  await (await resume()).save({ ai: { profile: "fake" }, sessionId: "guest-session" });
  await run(app.db, "update runs set status = 'done' where id = ?", r.id);
  await setRunOutput(app, r.id, { verdict: "answer", answer: "文档在项目 A 的发布目录，版本待确认。" });
  return { r, resume };
}

async function trigger(e: RuleEvent, handover: true | { thread: "new" | "continue" }, reply?: "none" | "auto" | "silent") {
  const rule = await saveRule(app, {
    name: "值班交接", description: "有人进群时查清还没回答的问题", enabled: true, trigger: { event: "member-added" },
    actions: [{ type: "agent", handover, reply, runAsAnyone: true, runAsFor: "member" }],
  }, "user", "owner");
  await dispatchRuleEvent(app, e);
  const [fired] = await listFirings(app, rule.id);
  expect(fired.summary).toContain("小林");
  expect(fired.results[0]).toMatchObject({ action: "agent", ok: true, detail: expect.stringContaining("访客交接") });
  return getRun(app, fired.results[0].runId!);
}

async function checkDraft(next: Awaited<ReturnType<typeof getRun>>, chat_id?: string) {
  const create = vi.fn(async (_params: unknown) => ({ code: 0, data: { message_id: "om_draft" } }));
  setLarkClient({ im: { message: { create } } });
  const scope = next.input.assistantScope as { spaces: string[]; userId: string; lark: { chats: string[]; draft: boolean } };
  const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: next.spaceId!, runId: next.id, ...scope });
  try {
    const posted = await callTool((await toolContextForToken(app, prep.token))!, "lark_send", { chat_id, text: "版本已经确认" });
    expect(posted.text).toContain("草稿");
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: expect.objectContaining({ receive_id: "ou_owner", msg_type: "interactive" }) }));
    const card = await one<{ payload: string }>(app.db, "select payload from card_interactions where run_id = ? and purpose='draft'", next.id);
    expect(JSON.parse(card!.payload).target.chatId).toBe(ask.chatId);
  } finally {
    await revokeToolToken(prep.token);
  }
}

it("成员进群时交接问答、查询结论和未答项，新运行用规则的权限，群回复先给本人确认", async () => {
  const { r, resume } = await guestTurn();
  await addRunEvent(app, r.id, "tool", { id: "t1", title: "执行查询", kind: "execute", input: { command: ["find-doc", "原始参数"] }, status: "completed", output: "原始输出" });
  await addRunEvent(app, r.id, "tool", { id: "t2", title: "search", status: "failed", output: "错误输出" });
  await askAsGuest(app, { ...ask, messageId: "om_2", text: "谁来确认版本？" });
  for (const verdict of ["refuse", "ignore"]) {
    const stopped = (await askAsGuest(app, { ...ask, messageId: `om_${verdict}`, text: "另一条消息" }))!;
    await setRunOutput(app, stopped.id, { verdict });
  }
  const next = await trigger(joined(1), true);
  expect(next.lane).not.toBe(r.lane);
  expect(next.input).toMatchObject({
    handover: { thread: "new", turns: 4 }, spec: "assistant", lark: { chats: [ask.chatId], draft: true },
    rule: { runAsAnyone: true, runAsFor: "member" }, triggers: [{ event: "member-added", member: joined().member }],
  });
  expect(next.input.conversationId).toBeUndefined();
  expect(next.input.resumeSessionId).toBeUndefined();
  const task = String(next.input.task);
  for (const text of [ask.text, "文档在项目 A", "find-doc（完成）", "search（失败）", "谁来确认版本？", "尚未回答", "门卫已拒绝", "门卫已忽略"]) expect(task).toContain(text);
  expect(task.match(/尚未回答/g)).toHaveLength(1);
  expect(task).not.toMatch(/原始参数|原始输出|错误输出/);
  const logged = (await auditLog(app)).filter(row => row.action === "rule.handover");
  expect(logged).toHaveLength(1);
  expect(logged[0].detail).toMatchObject({ runId: next.id, chatId: ask.chatId, thread: "new", turns: 4 });
  expect(JSON.stringify(logged)).not.toMatch(/部署文档|发布目录|小王/);
  app.baseUrl = "http://127.0.0.1:1";
  await checkDraft(next, ask.chatId);
  const again = (await askAsGuest(app, { ...ask, messageId: "om_3", text: "再确认一下" }))!;
  expect(again).toMatchObject({ kind: "guest", lane: r.lane, input: { guestSpec: ask.guestSpec, fullAccess: false } });
  expect((await resume()).resume.resumeSessionId).toBe("guest-session");
});

it("continue 在访客的会话排队，接上原后端，接手后的资料留在规则运行", async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" } })];
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const { r, resume } = await guestTurn();
    const next = await trigger(joined(1), { thread: "continue" });
    expect(next).toMatchObject({ lane: r.lane, input: { conversationId: r.lane, handover: { thread: "continue", turns: 1 }, lark: { draft: true } } });
    expect((await resume()).resume.resumeSessionId).toBe("guest-session");
    await checkDraft(next);
    await run(app.db, "update runs set status = 'running' where id = ?", next.id);
    const result = await __testHandlers.get("agent")!({
      app, run: await getRun(app, next.id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, next.id, type, data)), output: data => setRunOutput(app, next.id, data),
    }) as { answer: string };
    await flushRunText(app, next.id);
    expect(JSON.parse(result.answer)).toMatchObject({ resumed: true, session: "guest-session", prompt: expect.stringContaining(ask.text) });
    expect((await resume()).resume.resumeSessionId).toBeUndefined();
    expect((await resume()).first).toBe(false);
  } finally { await server.close(); }
}, 60000);

it.each([0, undefined])("群里人数为 %s 时 continue 使用新会话，保留明确指定的回复方式", async users => {
  const { r, resume } = await guestTurn();
  const next = await trigger(joined(users), { thread: "continue" }, "none");
  expect(next.lane).not.toBe(r.lane);
  expect(next.input).toMatchObject({ handover: { thread: "new", turns: 1 }, lark: { draft: false, chats: [] } });
  expect(next.input.conversationId).toBeUndefined();
  expect((await resume()).resume.resumeSessionId).toBe("guest-session");
});

it("没有访客会话时正常交给规则指定的助手，明确的 auto 仍回复到原群", async () => {
  const next = await trigger(joined(1), { thread: "continue" }, "auto");
  expect(next.input).toMatchObject({ handover: { thread: "new", turns: 0 }, lark: { draft: false, chats: [ask.chatId] }, threadId: expect.any(String) });
  expect(next.input.task).not.toContain("访客交接");
});

it("同一规则的普通运行和交接运行互不合并，分别保留投递方式", async () => {
  await guestTurn();
  const rule = await saveRule(app, {
    name: "值班交接", description: "有人进群时先问候，再深查", enabled: true, trigger: { event: "member-added" },
    actions: [{ type: "agent", reply: "auto" }, { type: "agent", handover: true }],
  });
  await dispatchRuleEvent(app, joined(1));
  const [ordinary, handover] = await seqMap((await listFirings(app, rule.id))[0].results, item => getRun(app, item.runId!));
  expect(ordinary.id).not.toBe(handover.id);
  expect(ordinary.input.lark).toMatchObject({ draft: false });
  expect(handover.input.lark).toMatchObject({ draft: true });
  await run(app.db, "update runs set status = 'running' where id = ?", ordinary.id);
  expect(await takeSteering(app, ordinary.id)).toBeNull();
  const extra = { messageId: "om_more", topicId: null, at: new Date().toISOString(), summary: "再确认一次" };
  expect(await queueRuleSupplement(app, ordinary, [extra])).not.toBe(handover.id);
  expect(await queueRuleSupplement(app, handover, [extra])).toBeUndefined();
  expect((await getRun(app, handover.id)).input.triggers).toHaveLength(1);
});

it("静默交接只带同一机器人、同一群的最近 20 轮，逐条截长", async () => {
  for (let i = 0; i < 21; i++) {
    const turn = (await askAsGuest(app, { ...ask, messageId: `om_${i}`, text: `问第${i}轮${"甲".repeat(800)}问题尾部` }))!;
    await run(app.db, "update runs set status = 'done', created_at = ? where id = ?", new Date(Date.now() - (22 - i) * 1000).toISOString(), turn.id);
    await setRunOutput(app, turn.id, { answer: `答第${i}轮${"乙".repeat(1200)}回答尾部` });
  }
  await askAsGuest(app, { ...ask, messageId: "om_other_bot", bot: "other", text: "其他机器人" });
  await askAsGuest(app, { ...ask, messageId: "om_other_chat", chatId: "ocXdemo", text: "其他群" });
  const next = await trigger(joined(1), true, "silent");
  expect(next.input).toMatchObject({ handover: { thread: "new", turns: 20 }, silent: { chatId: ask.chatId } });
  expect(next.input.task).toContain("问第1轮");
  expect(next.input.task).toContain("答第20轮");
  expect(next.input.task).not.toMatch(/第0轮|问题尾部|回答尾部|其他机器人|其他群/);
});

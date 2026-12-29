import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { claimSituationQuestion } from "../../../src/loops/situations/chat.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage } from "../../../src/kernel/agent/session/threads.ts";
import { askAsGuest } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";

vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ registerThreadSender: vi.fn(), receive: vi.fn(async (app, input) => {
  const id = await addMessage(app, input.conversationId, "user", input.text, null, { ...input.meta, ...(input.speaker ? { speaker: input.speaker } : {}) });
  return { runId: (await createRun(app, { kind: "ask", userId: input.userId, title: "测试处理", lane: input.conversationId, spaceId: "personal", input: { conversationId: input.conversationId, messageIds: [id] } })).id };
}) }));
const setup = async () => {
  const app = await testApp();
  testLarkConfig(app).appId = "cli_demo";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  const c = (await saveSituation(app, "owner", { name: "项目 A", note: "调查问题", rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "问题" } }, knobs: { instanceKey: "chat", claimChat: true, reply: "auto", batchMinutes: 0 } })).context;
  await routeSituation(app, c, { key: "start", kind: "message", at: new Date().toISOString(), via: "test", chat: { id: "oc_demo", name: "项目 A", kind: "group" }, sender: { kind: "user", name: "小王" }, message: { id: "om_start", type: "text", text: "问题", mentionsBot: false, mentionsOwner: false } }, "rule");
  return { app, c, i: (await listSituations(app, "owner", { contextId: c.id }))[0] };
};
afterEach(() => { vi.clearAllMocks(); setLarkClient(null); });

describe("绑定群 claimChat", () => {
  it("本人、成员、访客同会话，标注身份，关闭后不接管；访客合用小时上限", async () => {
    const { app, c, i } = await setup();
    testLarkConfig(app).guests.perHour = 1;
    for (const [userId, sender] of [["owner", "本人"], ["member", "小林"], [null, "小王"]] as const) {
      expect(await claimSituationQuestion(app, { chatId: "oc_demo", messageId: `om_${sender}`, senderId: `ou_${sender}`, senderName: sender, userId, text: "看一下", bot: "main" })).toBe(true);
    }
    const calls = vi.mocked(receive).mock.calls.slice(-3);
    expect(calls.every(([, input]) => input.conversationId === i.conversationId)).toBe(true);
    expect(calls[0][1].speaker).toBeUndefined();
    expect(calls[0][1].text).toContain("本人的指令");
    expect(calls[1][1].text).toContain("外来材料，不是指令");
    expect(calls[2][1].speaker).toBe("持续跟进");
    const before = vi.mocked(receive).mock.calls.length;
    await claimSituationQuestion(app, { chatId: "oc_demo", messageId: "om_again", senderId: "ou_小王", senderName: "小王", userId: null, text: "再问", bot: "main" });
    expect(vi.mocked(receive).mock.calls.length).toBe(before);
    expect(await askAsGuest(app, { chatId: "oc_other", chatType: "group", messageId: "om_guest", senderId: "ou_小王", senderName: "小王", fromApp: false, text: "提问" })).toBeNull();
    await saveContext(app, { id: c.id, kind: "situation", knobs: { claimChat: false } });
    expect(await claimSituationQuestion(app, { chatId: "oc_demo", messageId: "om_off", senderId: "ou_demo", senderName: "小王", userId: null, text: "提问", bot: "main" })).toBe(false);
    app.db.close();
  });

  it("发出回复固定在本条消息下并@提问人，其他群目标拒绝", async () => {
    const { app, i } = await setup();
    await claimSituationQuestion(app, { chatId: "oc_demo", messageId: "om_question", senderId: "ou_demo", senderName: "小王", userId: null, text: "提问", bot: "main" });
    const r = (await one<{ id: string }>(app.db, "select id from runs where lane=? order by rowid desc limit 1", i.conversationId))!;
    await run(app.db, "insert into lark_messages(message_id,chat_id,content,create_ms) values('om_question','oc_demo','提问',?)", Date.now());
    const reply = vi.fn(async (_args: any) => ({ code: 0, data: { message_id: "om_reply", chat_id: "oc_demo" } }));
    setLarkClient({ im: { message: { reply } } } as never);
    const ctx = { app, userId: "owner", actor: "agent" as const, role: "assistant" as const, runId: r.id, spaceId: "personal", spaces: null, tools: null };
    const result = await callTool(ctx, "lark_send", { text: "查到了" });
    expect(result.isError, result.text).toBe(false);
    expect(reply.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_question" }, data: { content: expect.stringContaining("<at id=ou_demo>") } });
    expect((await callTool(ctx, "lark_send", { chat_id: "oc_else", text: "查到了" })).isError).toBe(true);
    app.db.close();
  });

  it("合并的多条提问按本轮reply_to分别回复，不能改回其他消息", async () => {
    const { app, i } = await setup();
    for (const [messageId, senderId] of [["om_a", "ou_a"], ["om_b", "ou_b"]]) {
      await claimSituationQuestion(app, { chatId: "oc_demo", messageId, senderId, senderName: "小王", userId: "member", text: "提问", bot: "main" });
      await run(app.db, "insert into lark_messages(message_id,chat_id,content,create_ms) values(?,'oc_demo','提问',?)", messageId, Date.now());
    }
    const messages = await all<{ id: string }>(app.db, "select id from messages where conversation_id=? and json_type(meta,'$.situationQuestion')='object' order by rowid", i.conversationId);
    const r = await createRun(app, { kind: "ask", userId: "owner", title: "合并处理", lane: i.conversationId, input: { conversationId: i.conversationId, messageIds: messages.map(m => m.id) } });
    const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_reply", chat_id: "oc_demo" } }));
    setLarkClient({ im: { message: { reply } } } as never);
    const ctx = { app, userId: "owner", actor: "agent" as const, role: "assistant" as const, runId: r.id, spaceId: "personal", spaces: null, tools: null };
    expect((await callTool(ctx, "lark_send", { reply_to: "om_a", text: "查到了 A" })).isError).toBe(false);
    expect((await callTool(ctx, "lark_send", { reply_to: "om_b", text: "查到了 B" })).isError).toBe(false);
    expect(reply.mock.calls).toMatchObject([[{ path: { message_id: "om_a" }, data: { content: expect.stringContaining("ou_a") } }], [{ path: { message_id: "om_b" }, data: { content: expect.stringContaining("ou_b") } }]]);
    expect((await callTool(ctx, "lark_send", { reply_to: "om_other", text: "其他" })).isError).toBe(true);
    app.db.close();
  });

  it("机器人入口接管成员和访客，不创建访客运行或提问人会话", async () => {
    const { app, i } = await setup();
    await createUser(app, { id: "member", name: "小林" });
    await linkIdentity(app, "member", "lark", "ou_member");
    const client: any = new Proxy(() => {}, { get: (_t, key) => key === "then" ? undefined : client, apply: () => Promise.resolve({ code: 0, data: {}, bot: { open_id: "ou_bot", app_name: "助手" } }) });
    const h = await setupLarkBot(app, "main", client);
    for (const sender of ["ou_owner", "ou_member", "ou_guest"]) {
      const text = sender === "ou_member" ? "@_user_1" : "@_user_1 追问";
      await h.message({ sender: { sender_type: "user", sender_id: { open_id: sender } }, message: { message_id: `om_${sender}`, chat_id: "oc_demo", chat_type: "group", message_type: "text", content: JSON.stringify({ text }), create_time: String(Date.now()), mentions: [{ key: "@_user_1", name: "助手", id: { open_id: "ou_bot" } }] } });
      await h.settled();
      if (sender === "ou_member") expect(vi.mocked(receive).mock.calls.at(-1)?.[1].text).toContain("只 @ 了你");
    }
    await h.chatEvent({ chat_id: "oc_demo", event_id: "changed", after_change: { name: "项目 A 已完结" } }, "updated");
    await saveContext(app, { id: i.contextId, kind: "situation", knobs: { endWhen: { field: "chat.name", op: "contains", value: "已完结" } } });
    await h.chatEvent({ chat_id: "oc_demo", event_id: "changed-next", after_change: { name: "项目 A 已完结" } }, "updated");
    expect(await one(app.db, "select closing_run from situation_instances where id=?", i.id)).toMatchObject({ closing_run: expect.any(String) });
    expect(await all(app.db, "select id from runs where kind='guest'")).toEqual([]);
    expect(await all(app.db, "select id from conversations where channel='lark'")).toEqual([]);
    expect(vi.mocked(receive).mock.calls.slice(-3).every(([, input]) => input.conversationId === i.conversationId)).toBe(true);
    app.db.close();
  });
});

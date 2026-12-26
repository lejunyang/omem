import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../../src/agents/tools.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { joinAskChat } from "../../../../../src/adapters/channels/lark/identity/lark-ask-join.ts";
import { askCard, postNotificationAsk } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../../../src/core/users.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

const app = await testApp();
const members = vi.fn(), invite = vi.fn(), post = vi.fn();
const outside = { data: { items: [], has_more: false } };

beforeAll(async () => {
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.webUrl = "https://omem.example.test";
  await createSpace(app, { id: "refund", name: "退款改造", kind: "project" });
  // A captured chat's name can carry the markup of its first message.
  await run(app.db, "insert into lark_cursors(chat_id, name) values(?, ?)", "oc_source", "项目 A <b>退款</b>群");
  await createUser(app, { id: "wang", name: "小王" });
  await addMember(app, "refund", "wang", "editor");
  post.mockImplementation(async () => ({ code: 0, data: { message_id: `om_demo_${post.mock.calls.length}` } }));
  setLarkClient({ im: { message: { create: post }, chatMembers: { get: members, create: invite } } });
});
afterAll(() => { setLarkClient(null); app.db.close(); });

/** 小王's assistant, in the group 小王 talks to it in (or a web conversation), asks the owner. */
async function askOwner(where: "group" | "web", to = "owner") {
  const thread = await createThread(app, where === "group"
    ? { spaceId: "refund", channel: "lark", key: "oc_source", userId: "wang", title: "退款口径", settings: { group: true } }
    : { spaceId: "refund", channel: "web", userId: "wang", title: "退款口径" });
  const runId = `r_${thread.id}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "ask", "refund", "running", "t", JSON.stringify({ conversationId: thread.id }), new Date().toISOString());
  const ctx = (await toolContextForToken(app, issueToolToken({ runId, spaceId: "refund", spaces: null, tools: null, actor: "agent", userId: "wang" })))!;
  await callTool(ctx, "ask_user", { to, question: "退款按新口径修数据可以吗？\n\n**现在** 项目 A 群反馈退款金额不一致，已查到旧脚本按整单汇总。\n\n**问题** 按商品行重算会改变月报，需要你确认。", options: ["可以", "先不"] });
  return { thread, runId, ask: (await listAsks(app, { conversationId: thread.id, status: "pending" }))[0] };
}

async function delivered(askId: string) {
  await postNotificationAsk(app, askId, { userId: "ou_owner" }, "需要你回答");
  return post.mock.calls.at(-1)![0].data.content as string;
}

it("a question asked for someone else names its group and links the group and the whole conversation, before and after the answer", async () => {
  const { thread, ask } = await askOwner("group");
  expect(ask).toMatchObject({ userId: "owner", askedBy: "wang" });
  members.mockResolvedValueOnce(outside);
  const card = await delivered(ask.id);
  expect(card).toContain("来自群「项目 A 退款 群」 · 由小王发起");
  expect(card).not.toContain("openChatId=");
  expect(card).toContain(`https://omem.example.test/#/ask/${thread.id}`);
  expect(card).toContain("拉我进群");
  expect(card).toContain("ask:join");
  await answerAsk(app, ask.id, { choice: 0, by: "owner" });
  const answered = JSON.stringify(await askCard(app, await getAsk(app, ask.id)));
  expect(answered).toContain("来自群「项目 A 退款 群」 · 由小王发起");
  expect(answered).toContain("openChatId=oc_source");
  expect(answered).toContain(`#/ask/${thread.id}`);
  expect(answered).not.toContain("拉我进群");
  await expect(joinAskChat(app, ask.id, "owner")).rejects.toThrow("提问已结束");
});

it("from a conversation outside a group: no group and no button, the conversation still linked", async () => {
  const { thread, ask } = await askOwner("web");
  const card = JSON.stringify(await askCard(app, ask));
  expect(card).toContain("小王 的助手替 ta 问你");
  expect(card).not.toContain("来自群");
  expect(card).not.toContain("拉我进群");
  expect(card).toContain(`#/ask/${thread.id}`);
});

it("拉我进群: only the person asked, the bot adds them to the source group, audited, and the question stays open", async () => {
  vi.clearAllMocks();
  const { runId, ask } = await askOwner("group");
  const message = `m_${ask.id}`;
  await recordInteraction(app, { purpose: "ask", payload: { askId: ask.id }, messageId: message, chatId: null, conversationId: ask.conversationId, runId, allowed: [] });
  const click = (who: string) => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: message }, action: { value: { action: "ask:join" } } });
  members.mockResolvedValue({ data: { items: [], has_more: false } });
  invite.mockResolvedValue({ code: 0, data: {} });
  expect((await click("ou_stranger")).toast.type).toBe("error");
  expect(invite).not.toHaveBeenCalled();
  const reply = await click("ou_owner");
  expect(reply.toast).toMatchObject({ type: "success", content: "已把你拉进群" });
  expect(JSON.stringify(reply.card)).toContain("openChatId=oc_source");
  expect(JSON.stringify(reply.card)).not.toContain("拉我进群");
  expect(JSON.stringify(reply.card)).toContain("opt_0__");
  expect(invite).toHaveBeenCalledWith(expect.objectContaining({ path: { chat_id: "oc_source" }, data: { id_list: ["ou_owner"] } }));
  expect(await one(app.db, "select json_extract(detail,'$.result') result from audit_events where action='asks.join_source_chat' and json_extract(detail,'$.askId')=?", ask.id)).toEqual({ result: "已加入" });
  expect(await one(app.db, "select 1 from run_events where run_id=? and data like '%点了拉我进群%'", runId)).toBeTruthy();
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  members.mockResolvedValue({ data: { items: [{ member_id: "ou_owner" }], has_more: false } });
  expect((await click("ou_owner")).toast.content).toBe("你已经在这个群里");
});

it("a member on a later page gets the link only, a failed lookup still delivers the question", async () => {
  const { ask } = await askOwner("group");
  members.mockResolvedValueOnce({ data: { items: [], has_more: true, page_token: "next" } });
  members.mockResolvedValueOnce({ data: { items: [{ member_id: "ou_owner" }], has_more: false } });
  const card = await delivered(ask.id);
  expect(card).toContain("openChatId=oc_source");
  expect(card).not.toContain("拉我进群");
  members.mockRejectedValueOnce(new Error("暂时不可用"));
  const fallback = await delivered(ask.id);
  expect(fallback).toContain("拉我进群");
  expect(fallback).toContain("打开群聊");
});

it("a reader of the space does not get the sender's private thread, and losing access blocks joins", async () => {
  await createUser(app, { id: "li", name: "小李" });
  await addMember(app, "refund", "li");
  const { ask } = await askOwner("group", "li");
  const card = JSON.stringify(await askCard(app, ask));
  expect(card).toContain("来自群");
  expect(card).not.toContain("看完整对话");
  await removeMember(app, "refund", "li");
  expect(JSON.stringify(await askCard(app, ask))).not.toContain("来自群");
  await expect(joinAskChat(app, ask.id, "li")).rejects.toThrow("没有可进的群");
});

it("admin approval, refusal and concurrent closure do not count as answers or borrow a login", async () => {
  const { ask } = await askOwner("group");
  members.mockResolvedValue(outside);
  invite.mockClear();
  invite.mockResolvedValueOnce({ code: 0, data: { pending_approval_id_list: ["ou_owner"] } });
  await expect(joinAskChat(app, ask.id, "owner")).resolves.toMatchObject({ access: "requested" });
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  invite.mockResolvedValueOnce({ code: 4 });
  await expect(joinAskChat(app, ask.id, "owner")).rejects.toThrow("飞书拒绝");
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  members.mockImplementationOnce(async () => {
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    return outside;
  });
  await expect(joinAskChat(app, ask.id, "owner")).rejects.toThrow("提问已结束");
  expect(invite).toHaveBeenCalledTimes(2);
});

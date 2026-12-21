import { flushRecoveredReplies, retryChannelReply } from "../../../../../src/kernel/agent/session/inbox.ts";
import { registerBotReplies } from "../../../../../src/adapters/channels/lark/bot/replies.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { addMessage, conversationMessages, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { deliverAnswer } from "../../../../../src/adapters/channels/lark/messages/answer.ts";
import { larkConfig } from "../../../../../src/adapters/channels/lark/module/config.ts";
import { setTurnCard, startProgress, turnCard } from "../../../../../src/adapters/channels/lark/cards/lark-progress.ts";

const table = "| 项目 | 数量 |\n| :--- | ---: |\n| 项目 A | 3 |\n\n";
const long = table.repeat(11) + "最后一行";
const url = "https://tenant.larkoffice.com/docx/testDoc";
const ok = { code: 0 };
const access = ["docs:permission.member:create", "docs:permission.setting:write_only"];
const client = () => ({
  request: vi.fn(async () => ({ data: { app: { scopes: access.map(scope => ({ scope, token_types: ["tenant"] })) } } })),
  docx: {
    document: {
      convert: vi.fn(async (_args: any) => ({ ...ok, data: { first_level_block_ids: ["b"], blocks: [
        { block_id: "b", block_type: 31, table: { property: { merge_info: [] } } },
      ] } })),
      create: vi.fn(async () => ({ ...ok, data: { document: { document_id: "testDoc" } } })),
    },
    documentBlockDescendant: { create: vi.fn(async (_args: any) => ok) },
  },
  drive: {
    v2: { permissionPublic: { patch: vi.fn(async (_args: any) => ok) } },
    meta: { batchQuery: vi.fn(async () => ({ ...ok, data: { metas: [{ doc_token: "testDoc", url }] } })) },
    permissionMember: { create: vi.fn(async (_args: any) => ok) },
  },
  im: {
    file: { create: vi.fn(async (_args: any) => ({ file_key: "file_answer" })) },
    message: {
      patch: vi.fn(async (_args: any) => ok),
      reply: vi.fn(async (_args: any) => ({ ...ok, data: { message_id: "om_reply" } })),
    },
  },
});
let app: ReturnType<typeof testApp>;
let bot: ReturnType<typeof client>;
const at = { chatId: "oc_chat", messageId: "om_ask", inThread: true };
function target(group = false) {
  const thread = createThread(app, { spaceId: "personal", userId: "owner", channel: "lark", key: at.chatId, settings: { group } });
  const id = addMessage(app, thread.id, "user", "整理一下", null, { larkSenderId: "ou_asker" });
  const runId = createRun(app, { userId: "owner", kind: "ask", title: "整理", input: { conversationId: thread.id, messageIds: [id] } }).id;
  return { runId, chatId: at.chatId, replyTo: at.messageId, inThread: true, uuid: `reply-${runId}` };
}
beforeEach(() => {
  app = testApp();
  larkConfig(app).appId = "cli_sample";
  bot = client();
  setLarkClient(bot);
});
afterEach(() => { setLarkClient(null); app.db.close(); });

it.each([false, true])("writes the complete answer to a private bot doc, scoped to its original chat (group=%s)", async group => {
  const to = target(group);
  const { docx, drive, im } = bot;
  expect(await deliverAnswer(app, to, "om_card", long, "id test")).toBe("om_card");
  expect(docx.document.convert).toHaveBeenCalledWith({ data: { content_type: "markdown", content: long } });
  expect(drive.v2.permissionPublic.patch.mock.calls[0][0].data.link_share_entity).toBe("closed");
  expect(drive.v2.permissionPublic.patch).toHaveBeenCalledBefore(docx.documentBlockDescendant.create);
  expect(docx.documentBlockDescendant.create.mock.calls[0][0].data.descendants[0].table.property).not.toHaveProperty("merge_info");
  expect(drive.permissionMember.create).toHaveBeenCalledWith({
    path: { token: "testDoc" }, params: { type: "docx", need_notification: false },
    data: { member_type: group ? "openchat" : "openid", member_id: group ? at.chatId : "ou_asker", perm: "view" },
  });
  expect(im.message.patch.mock.calls[0][0].data.content).toContain(url);
  expect(im.message.reply).not.toHaveBeenCalled();
  await deliverAnswer(app, to, "om_card", long);
  expect(docx.document.create).toHaveBeenCalledTimes(1);
});

it("leaves four tables and fenced examples on the card, but counts bytes even for short Chinese answers", async () => {
  const to = target();
  await deliverAnswer(app, to, null, table.repeat(4) + "\n```md\n" + table + "```");
  expect(bot.docx.document.convert).not.toHaveBeenCalled();
  await deliverAnswer(app, to, null, "中".repeat(10000));
  expect(bot.im.message.reply.mock.calls[1][0].data.content).toContain(url);
});

it("does not post the same rejected card again, and sends the original file if granting access fails", async () => {
  const to = target();
  bot.im.message.patch.mockRejectedValueOnce({ response: { data: { code: 230099, msg: "ErrCode: 11310; card table number over limit" } } });
  bot.drive.permissionMember.create.mockResolvedValueOnce({ code: 1 });
  expect(await deliverAnswer(app, to, "om_card", "完整正文")).toBe("om_reply");
  expect(bot.im.file.create.mock.calls[0][0].data.file.toString()).toBe("完整正文");
  expect(bot.im.message.reply).toHaveBeenCalledTimes(1);
  expect(bot.im.message.reply.mock.calls[0][0]).toMatchObject({ path: { message_id: at.messageId }, data: { msg_type: "file", reply_in_thread: true } });
  expect(bot.im.message.patch.mock.calls[1][0].data.content).toContain("Markdown 文件");
  expect(bot.im.message.patch.mock.calls[1][0].data.content).not.toContain(url);
});

it("preserves the progress id on a failed file reply and records the actual holder on retry", async () => {
  const to = target();
  bot.request.mockResolvedValue({ data: { app: { scopes: [] } } });
  setTurnCard(app, to.runId, "om_progress");
  const p = await startProgress(app, at, to.runId, false);
  bot.im.message.reply.mockRejectedValueOnce(new Error("offline"));
  await expect(p.finish(long)).rejects.toThrow("offline");
  expect(turnCard(app, to.runId)).toBe("om_progress");
  expect(await p.finish(long)).toBe("om_reply");
  expect(turnCard(app, to.runId)).toBeNull();
  expect(bot.docx.document.create).not.toHaveBeenCalled();
  expect(bot.im.message.reply.mock.calls[1][0].data.uuid).toBe(bot.im.message.reply.mock.calls[0][0].data.uuid);
});

it("falls back to byte-bounded Unicode text without granting another chat access or losing the end", async () => {
  const to = { ...target(true), chatId: "oc_other" };
  const text = "中😀".repeat(40001) + "最后一行";
  bot.im.file.create.mockRejectedValueOnce(new Error("no upload"));
  await deliverAnswer(app, to, null, text);
  expect(bot.docx.document.create).not.toHaveBeenCalled();
  const parts = bot.im.message.reply.mock.calls.map(([a]) => a.data);
  expect(parts.every(p => p.msg_type === "text" && Buffer.byteLength(p.content) < 150000 && !/\\u[dD][89a-fA-F]/.test(p.content))).toBe(true);
  expect(new Set(parts.map(p => p.uuid)).size).toBe(parts.length);
  expect(parts.map(p => JSON.parse(p.content).text).join("")).toBe(text);
});

it("recovers an older queued answer on its own interim card after the run lost that card id", async () => {
  const { runId } = target();
  const thread = getRun(app, runId).input.conversationId as string;
  registerBotReplies(app, "main", bot, "lark", {});
  addMessage(app, thread, "assistant", "正在整理", null, { runId, interim: true, larkMessageId: "om_original" });
  addMessage(app, thread, "assistant", "另一轮", null, { runId: "other", interim: true, larkMessageId: "om_other" });
  const id = addMessage(app, thread, "assistant", long, runId);
  expect(retryChannelReply(app, runId, { replyTo: at.messageId, inThread: true })).toBe(true);
  await flushRecoveredReplies(app);
  await flushRecoveredReplies(app);
  expect(bot.im.message.patch).toHaveBeenCalledTimes(1);
  expect(bot.im.message.patch.mock.calls[0][0].path.message_id).toBe("om_original");
  expect(bot.im.message.reply).not.toHaveBeenCalled();
  expect(conversationMessages(app, thread).find(m => m.id === id)?.meta).toMatchObject({ larkMessageId: "om_original", deliveredAt: expect.any(String) });
});

it("keeps the delivered file when only the status card needs retrying", async () => {
  const to = target();
  bot.request.mockResolvedValue({ data: { app: { scopes: [] } } });
  bot.im.message.patch.mockRejectedValueOnce(new Error("card update failed"));
  expect(await deliverAnswer(app, to, "om_card", long, "id test")).toBe("om_reply");
  expect(bot.im.message.reply).toHaveBeenCalledTimes(1);
  expect(bot.im.message.patch).toHaveBeenCalledTimes(2);
  expect(bot.im.message.patch.mock.calls[1][0].data.content).toContain("Markdown 文件");
});

it("handles a direct message rejected for size without repeating its content in the card", async () => {
  const to = target();
  bot.im.message.reply.mockRejectedValueOnce({ response: { data: { code: 230025 } } });
  await deliverAnswer(app, to, null, "这段正文在展开引用后超限");
  const second = bot.im.message.reply.mock.calls[1][0].data.content;
  expect(second).toContain(url);
  expect(second).not.toContain("展开引用");
});

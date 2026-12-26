import { deliverToThread, flushRecoveredReplies, retryChannelReply } from "../../../../../src/kernel/agent/session/inbox.ts";
import { registerBotReplies } from "../../../../../src/adapters/channels/lark/bot/replies.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { createRun, getRun, runEvents } from "../../../../../src/kernel/agent/run/runs.ts";
import { addMessage, conversationMessages, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { deliverAnswer } from "../../../../../src/adapters/channels/lark/messages/answer.ts";
import { maskPhones } from "../../../../../src/adapters/channels/lark/messages/audit.ts";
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
let app: Awaited<ReturnType<typeof testApp>>;
let bot: ReturnType<typeof client>;
const at = { chatId: "oc_chat", messageId: "om_ask", inThread: true };
async function target(group = false) {
  const thread = await createThread(app, { spaceId: "personal", userId: "owner", channel: "lark", key: at.chatId, settings: { group } });
  const id = await addMessage(app, thread.id, "user", "整理一下", null, { larkSenderId: "ou_asker" });
  const runId = (await createRun(app, { userId: "owner", kind: "ask", title: "整理", input: { conversationId: thread.id, messageIds: [id] } })).id;
  return { runId, chatId: at.chatId, replyTo: at.messageId, inThread: true, uuid: `reply-${runId}` };
}
beforeEach(async () => {
  app = await testApp();
  larkConfig(app).appId = "cli_sample";
  bot = client();
  setLarkClient(bot);
});
afterEach(() => { setLarkClient(null); app.db.close(); });

it.each([false, true])("writes the complete answer to a private bot doc, scoped to its original chat (group=%s)", async group => {
  const to = await target(group);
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
  const to = await target();
  await deliverAnswer(app, to, null, table.repeat(4) + "\n```md\n" + table + "```");
  expect(bot.docx.document.convert).not.toHaveBeenCalled();
  await deliverAnswer(app, to, null, "中".repeat(10000));
  expect(bot.im.message.reply.mock.calls[1][0].data.content).toContain(url);
});

it("does not post the same rejected card again, and sends the original file if granting access fails", async () => {
  const to = await target();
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
  const to = await target();
  bot.request.mockResolvedValue({ data: { app: { scopes: [] } } });
  await setTurnCard(app, to.runId, "om_progress");
  const p = await startProgress(app, at, to.runId, false);
  bot.im.message.reply.mockRejectedValueOnce(new Error("offline"));
  await expect(p.finish(long)).rejects.toThrow("offline");
  expect(await turnCard(app, to.runId)).toBe("om_progress");
  expect(await p.finish(long)).toBe("om_reply");
  expect(await turnCard(app, to.runId)).toBeNull();
  expect(bot.docx.document.create).not.toHaveBeenCalled();
  expect(bot.im.message.reply.mock.calls[1][0].data.uuid).toBe(bot.im.message.reply.mock.calls[0][0].data.uuid);
});

it("falls back to byte-bounded Unicode text without granting another chat access or losing the end", async () => {
  const to = { ...await target(true), chatId: "oc_other" };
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
  const { runId } = await target();
  const thread = (await getRun(app, runId)).input.conversationId as string;
  registerBotReplies(app, "main", bot, "lark", {});
  await addMessage(app, thread, "assistant", "正在整理", null, { runId, interim: true, larkMessageId: "om_original" });
  await addMessage(app, thread, "assistant", "另一轮", null, { runId: "other", interim: true, larkMessageId: "om_other" });
  const id = await addMessage(app, thread, "assistant", long, runId);
  expect(await retryChannelReply(app, runId, { replyTo: at.messageId, inThread: true })).toBe(true);
  await flushRecoveredReplies(app);
  await flushRecoveredReplies(app);
  expect(bot.im.message.patch).toHaveBeenCalledTimes(1);
  expect(bot.im.message.patch.mock.calls[0][0].path.message_id).toBe("om_original");
  expect(bot.im.message.reply).not.toHaveBeenCalled();
  expect((await conversationMessages(app, thread)).find(m => m.id === id)?.meta).toMatchObject({ larkMessageId: "om_original", deliveredAt: expect.any(String) });
});

it("keeps the delivered file when only the status card needs retrying", async () => {
  const to = await target();
  bot.request.mockResolvedValue({ data: { app: { scopes: [] } } });
  bot.im.message.patch.mockRejectedValueOnce(new Error("card update failed"));
  expect(await deliverAnswer(app, to, "om_card", long, "id test")).toBe("om_reply");
  expect(bot.im.message.reply).toHaveBeenCalledTimes(1);
  expect(bot.im.message.patch).toHaveBeenCalledTimes(2);
  expect(bot.im.message.patch.mock.calls[1][0].data.content).toContain("Markdown 文件");
});

it("handles a direct message rejected for size without repeating its content in the card", async () => {
  const to = await target();
  bot.im.message.reply.mockRejectedValueOnce({ response: { data: { code: 230025 } } });
  await deliverAnswer(app, to, null, "这段正文在展开引用后超限");
  const second = bot.im.message.reply.mock.calls[1][0].data.content;
  expect(second).toContain(url);
  expect(second).not.toContain("展开引用");
});

// ---- Feishu's audit refuses the text itself ------------------------------------------
const phone = "13800138000";
const refusal = () => Object.assign(new Error("Request failed with status code 400"), { response: { data: { code: 230028, msg: "The messages do NOT pass the audit, ext=contain sensitive data: CHINA_PHONE_NUMBER" } } });
/** Refuses what `bad` matches, like Feishu does with the numbers it finds. */
function audit(bad: RegExp) {
  const check = (args: any) => { if (bad.test(args.data.content)) throw refusal(); };
  bot.im.message.patch.mockImplementation(async args => { check(args); return ok; });
  bot.im.message.reply.mockImplementation(async args => { check(args); return { ...ok, data: { message_id: "om_reply" } }; });
}
const events = async (runId: string) => (await runEvents(app, runId)).map(e => (e.data as { text?: string }).text);

it("hides phone numbers, not the digits of ids and longer numbers", () => {
  expect(maskPhones(`电话${phone}、+86 138-0013-8000、86${phone}、{"phone":"${phone}"}`)).toBe('电话138****8000、+86 138****8000、86138****8000、{"phone":"138****8000"}');
  const kept = `ou_${phone}ab、7${phone}0123456、1380013800、12800138000`;
  expect(maskPhones(kept)).toBe(kept);
});

it("sends a refused answer once more with the phone number hidden, on the same card, linking to the original", async () => {
  app.config.webUrl = "https://omem.example.com";
  audit(new RegExp(phone));
  const to = await target();
  expect(await deliverAnswer(app, to, "om_card", `商家电话 ${phone}，已核对`, "id test")).toBe("om_card");
  expect(bot.im.message.reply).not.toHaveBeenCalled();
  expect(bot.im.message.patch).toHaveBeenCalledTimes(2);
  const shown = bot.im.message.patch.mock.calls[1][0].data.content;
  expect(shown).toContain("138****8000，已核对");
  expect(shown).toContain(`https://omem.example.com/#/ask/${(await getRun(app, to.runId)).input.conversationId}`);
  expect(await events(to.runId)).toContain("飞书审核没放行这条回复，把像手机号的数字打码后发出");

  // Without a card each attempt has a key of its own: Feishu must not answer the second with the first.
  await deliverAnswer(app, to, null, `商家电话 ${phone}`);
  expect(bot.im.message.reply.mock.calls.map(([a]) => a.data.uuid)).toEqual([to.uuid, `${to.uuid}-masked`]);
});

it("says so with a link when the masked answer is refused too, and other failures still reach the retry queue", async () => {
  audit(/客户名单/);
  const to = await target();
  await deliverAnswer(app, to, null, `客户名单：${phone}`);
  await deliverAnswer(app, to, null, "客户名单：略");
  const sent = bot.im.message.reply.mock.calls.map(([a]) => a.data.content as string);
  // Three attempts with a number to hide, two without.
  expect(sent).toHaveLength(5);
  for (const i of [2, 4]) { expect(sent[i]).toContain("飞书审核没放行"); expect(sent[i]).not.toContain("客户名单"); }
  bot.im.message.reply.mockReset().mockRejectedValue(new Error("socket hang up"));
  await expect(deliverAnswer(app, to, null, `电话 ${phone}`)).rejects.toThrow("socket hang up");
  expect(bot.im.message.reply).toHaveBeenCalledTimes(1);
});

it("a saved reply Feishu refuses leaves the queue after one round, and a digest's folded record is masked with it", async () => {
  registerBotReplies(app, "main", bot, "lark", {});
  audit(new RegExp(phone));
  const to = await target();
  const conversationId = (await getRun(app, to.runId)).input.conversationId as string;
  await addMessage(app, conversationId, "assistant", `电话 ${phone}`, to.runId);
  expect(await retryChannelReply(app, to.runId, { replyTo: at.messageId, inThread: true })).toBe(true);
  await flushRecoveredReplies(app);
  await flushRecoveredReplies(app);
  expect(bot.im.message.reply.mock.calls.map(([a]) => a.data.uuid)).toEqual([to.uuid, `${to.uuid}-masked`]);
  const saved = (await conversationMessages(app, conversationId)).at(-1)!;
  expect(saved).toMatchObject({ text: `电话 ${phone}`, meta: { deliveredAt: expect.any(String) } });

  bot.im.message.reply.mockClear();
  expect(await deliverToThread(app, conversationId, "今天的汇总", { details: `联系人 ${phone}`, larkReplyTo: at.messageId })).toBe(true);
  const [first, second] = bot.im.message.reply.mock.calls.map(([a]) => a.data.content as string);
  expect(first).toContain(phone);
  expect(second).toContain("联系人 138****8000");
  expect(bot.im.message.reply).toHaveBeenCalledTimes(2);
});

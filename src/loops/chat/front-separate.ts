import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { unreachableChannel } from "../../kernel/channels/points.ts";
import { channelOf } from "../../kernel/channels/registry.ts";
import { run } from "../../core/db.ts";
import { turnSpaceFor } from "../../core/users.ts";
import { webLink } from "../../core/util.ts";
import { chatWatch } from "./channel-points.ts";
import { carried, frontInput, openingSeparate, staysHere } from "./front-desk.ts";
import { deliverToThread, queueTurn, replyAddress } from "../../kernel/agent/session/inbox.ts";
import { getRun, setRunOutput, stopRequested, type Run } from "../../kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../kernel/agent/session/threads.ts";

/** The first words of the topic: it hangs under the person's own message, which says the rest. */
const OPENING = "收到，在这个话题里处理。";

/**
 * Another matter, worked on beside the turn at work: on Feishu in a topic opened from the person's own message
 * in the chat, elsewhere in a new conversation. A message already in a topic never comes here (front-desk.ts).
 */
export async function startSeparate(app: App, front: Run, rawTitle: string) {
  const { thread, messages, userId } = await frontInput(app, front);
  const title = rawTitle.replace(/\s+/g, " ").trim();
  const out = (await getRun(app, front.id)).output;
  if (out.handedTo || out.passedTo || openingSeparate.has(front.id)) return "这几条消息已经交出去了。";
  if (staysHere(thread, messages)) return "已经在话题里，不再另开；用 hand_to_assistant 让主助手在这里接着答。";
  const address = replyAddress(messages);
  const chatId = thread.key ?? "";
  const lark = thread.channel === "lark" || thread.channel.startsWith("lark:");
  if (lark && (!chatId || !address.larkReplyTo)) return "找不到飞书原消息，不能从这里开话题。";
  openingSeparate.add(front.id);
  try {
    // Through the conversation's own instance, as the bot it belongs to; not connected throws the channel's own error.
    const opened = lark ? await (async () => {
      const anchor = address.larkReplyTo!;
      const inst = channelOf(app, thread.channel);
      if (!inst?.openTopic) throw unreachableChannel(thread.channel);
      const topic = await inst.openTopic({ channel: thread.channel, chatId, messageId: anchor }, OPENING);
      return { topicId: topic.topicId!, messageId: topic.replyTo!, anchor };
    })() : undefined;
    if (stopRequested(front.id)) return "这次前台轮已停止。";
    const next = await createThread(app, { userId, spaceId: await turnSpaceFor(app, userId, thread.spaceId), title,
      channel: opened ? thread.channel : thread.channel === "cli" ? "cli" : "web",
      key: opened ? `${chatId}#${opened.topicId}` : null,
      settings: { links: [thread.id], separatedFrom: thread.id, ...(opened ? { lastMessageId: opened.messageId, lastTopicId: opened.topicId, group: thread.settings.group } : {}) } });
    const context = opened && thread.settings.group ? await chatWatch("lark")?.chatContext?.(app, chatId, opened.topicId) ?? "" : "";
    const copied = await seqMap(messages, async m => {
      const meta = { ...m.meta, separatedFrom: { conversationId: thread.id, messageId: m.id } };
      if (opened && context) Object.assign(meta, { context, contextLabel: "群里" });
      if (opened) Object.assign(meta, { externalId: opened.messageId, larkInThread: true, topicId: opened.topicId, topicRootId: opened.anchor });
      return { text: m.text, meta, id: await addMessage(app, next.id, "user", m.text, null, meta) };
    });
    const queued = (await queueTurn(app, next, copied, { userId, trigger: front.trigger, answer: true, input: {
      separated: true, ...(opened ? { recoverReply: true } : {}), ...carried(front),
    } }))!;
    const movedTo = { conversationId: next.id, runId: queued.runId };
    for (const m of messages) await run(app.db, "update messages set meta=json_set(meta,'$.movedTo',json(?)) where id=?", JSON.stringify(movedTo), m.id);
    const link = opened
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}&openThreadId=${encodeURIComponent(opened.topicId)}`
      : webLink(app, `#/ask/${encodeURIComponent(next.id)}`);
    const moveReply = `这件事在[${opened ? "新话题" : "新会话"}](${link})里单独处理。`;
    await setRunOutput(app, front.id, { handedTo: queued.runId, movedTo, moveReply });
    const meta = { front: true, movedTo, replyTo: messages.map(m => m.id) };
    if (opened) {
      // The topic shows under their message in the chat already: only omem's own page keeps the link.
      await addMessage(app, thread.id, "assistant", moveReply, null, meta);
      return "已在对方那条消息下开了话题，主助手在里面接着做。";
    }
    await deliverToThread(app, thread.id, moveReply, { ...meta, ...address });
    return "已转到新会话，指路消息已留在原会话。";
  } finally {
    openingSeparate.delete(front.id);
  }
}

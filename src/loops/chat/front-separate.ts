import type { App } from "../../core/app.ts";
import type { ChatAddress } from "../../kernel/channels/contract.ts";
import { unreachableChannel } from "../../kernel/channels/points.ts";
import { channelOf, deliverTo } from "../../kernel/channels/registry.ts";
import { run } from "../../core/db.ts";
import { turnSpaceFor } from "../../core/users.ts";
import { truncate, webLink } from "../../core/util.ts";
import { chatWatch } from "./channel-points.ts";
import { carried, frontInput, openingSeparate } from "./front-desk.ts";
import { deliverToThread, queueTurn, replyAddress } from "../../kernel/agent/session/inbox.ts";
import { getRun, setRunOutput, stopRequested, type Run } from "../../kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../kernel/agent/session/threads.ts";

export async function startSeparate(app: App, front: Run, rawTitle: string) {
  const { thread, messages, userId } = frontInput(app, front);
  const title = rawTitle.replace(/\s+/g, " ").trim();
  const out = getRun(app, front.id).output;
  if (out.handedTo || out.passedTo || openingSeparate.has(front.id)) return "这几条消息已经交出去了。";
  const address = replyAddress(messages);
  const [chatId, oldTopic] = (thread.key ?? "").split("#");
  const lark = thread.channel === "lark" || thread.channel.startsWith("lark:");
  if (lark && (!chatId || !address.larkReplyTo)) return "找不到飞书原消息，不能从这里开话题。";
  openingSeparate.add(front.id);
  try {
    // Through the conversation's own instance, as the bot it belongs to; not connected throws the channel's own error.
    const opened = lark ? await (async () => {
      const at: ChatAddress = { channel: thread.channel, chatId, kind: thread.settings.group ? "group" : "p2p" };
      let anchor = address.larkReplyTo!;
      if (oldTopic || address.larkInThread) {
        const sender = messages[0].meta.larkSenderId;
        const quote = truncate(messages.map(m => m.text).join("\n"), 1200);
        const mention = typeof sender === "string" && /^ou_[\w-]+$/.test(sender) ? `<at user_id="${sender}"></at> ` : "";
        // The text of the request is a quotation, never a mention or other Feishu markup.
        const plain = (s: string) => s.replace(/[<>]/g, c => c === "<" ? "＜" : "＞");
        const root = await deliverTo(app, at, `${mention}${plain(title)}\n\n${plain(quote).split("\n").map(line => `> ${line}`).join("\n")}`,
          { plain: true, dedupeKey: `front-root-${front.id}`, purpose: "progress" });
        if (!root) throw unreachableChannel(thread.channel);
        anchor = root.messageId;
      }
      const inst = channelOf(app, thread.channel);
      if (!inst?.openTopic) throw unreachableChannel(thread.channel);
      const topic = await inst.openTopic({ channel: thread.channel, chatId, messageId: anchor }, title.replace(/[<>]/g, ""));
      return { topicId: topic.topicId!, messageId: topic.replyTo!, anchor };
    })() : undefined;
    if (stopRequested(front.id)) return "这次前台轮已停止。";
    const next = createThread(app, { userId, spaceId: turnSpaceFor(app, userId, thread.spaceId), title,
      channel: opened ? thread.channel : thread.channel === "cli" ? "cli" : "web",
      key: opened ? `${chatId}#${opened.topicId}` : null,
      settings: { links: [thread.id], separatedFrom: thread.id, ...(opened ? { lastMessageId: opened.messageId, lastTopicId: opened.topicId, group: thread.settings.group } : {}) } });
    const context = opened && thread.settings.group ? chatWatch("lark")?.chatContext?.(app, chatId, opened.topicId) ?? "" : "";
    const copied = messages.map(m => {
      const meta = { ...m.meta, separatedFrom: { conversationId: thread.id, messageId: m.id } };
      if (opened && context) Object.assign(meta, { context, contextLabel: "群里" });
      if (opened) Object.assign(meta, { externalId: opened.messageId, larkInThread: true, topicId: opened.topicId, topicRootId: opened.anchor });
      return { text: m.text, meta, id: addMessage(app, next.id, "user", m.text, null, meta) };
    });
    const queued = queueTurn(app, next, copied, { userId, trigger: front.trigger, answer: true, input: {
      separated: true, ...(opened ? { recoverReply: true } : {}), ...carried(front),
    } })!;
    const movedTo = { conversationId: next.id, runId: queued.runId };
    for (const m of messages) run(app.db, "update messages set meta=json_set(meta,'$.movedTo',json(?)) where id=?", JSON.stringify(movedTo), m.id);
    const link = opened
      ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}&openThreadId=${encodeURIComponent(opened.topicId)}`
      : webLink(app, `#/ask/${encodeURIComponent(next.id)}`);
    const label = opened ? "新话题" : "新会话";
    const moveReply = `这是另一件事，在[${label}](${link})里处理。`;
    setRunOutput(app, front.id, { handedTo: queued.runId, movedTo, moveReply });
    await deliverToThread(app, thread.id, moveReply, {
      front: true, runId: front.id, movedTo, replyTo: messages.map(m => m.id), ...address,
      ...(opened ? { recoverReply: true } : {}),
    });
    return `已转到${label}，指路消息已留在原会话。`;
  } finally {
    openingSeparate.delete(front.id);
  }
}

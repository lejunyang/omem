import { seqEvery, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { listThreads, describeThread, findThread, threadMessages, handedReportAgent, canReadThread } from "../../../kernel/agent/session/threads.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { HttpError, localStamp, truncate } from "../../../core/util.ts";
import { inAnsweredChat } from "../work/evidence.ts";
import { runThread } from "../../../kernel/tools/scope.ts";
import { readerConversation, readerChats } from "../../../kernel/identity/chat-readers.ts";
import { recordReadMessages } from "../../../kernel/base/message-origins.ts";
import { citeText } from "../../sources/links/cite-anchors.ts";
import { visibleRefText } from "../../sources/tools/resolve.ts";
import { readerOf } from "../../../kernel/tools/turn.ts";
import { requireContextOpen } from "../../../kernel/modules/context-classes.ts";

export function registerConversationTools() {
  def({
    name: "list_conversations",
    write: false,
    description: "列出会话（网页、飞书私聊/群/话题、Telegram、QQ 等），带摘要。用来找“上次在哪个群/话题里聊过 X”，再用 read_conversation 读原话。",
    schema: z.object({ query: z.string().optional().describe("按标题或摘要筛选"), channel: z.string().optional(), include_archived: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional() }),
    handler: async (ctx, a) => {
      // Conversations are chats (src/context/sources/context.ts): not listed or read while chats are off.
      requireContextOpen("chats", "列会话");
      // Each person's list contains only their own threads, even if they could read another one by id.
      const list = readersFor(ctx).length > 1 ? [] : (await listThreads(ctx.app, { query: a.query, channel: a.channel, includeArchived: a.include_archived ?? !!a.query, limit: a.limit ?? 20, userId: ctx.userId }))
        .filter(t => !ctx.spaces || ctx.spaces.includes(t.spaceId));
      return list.length ? list.map((t) => describeThread(t, ctx.app.config.timezone)).join("\n") : "没有找到会话。也可以用 search 搜对话内容（材料类型 conversation）。";
    },
  });

  def({
    name: "read_conversation",
    write: false,
    description: "读取一个会话的消息记录（默认最近 30 条；before 往前翻）。",
    schema: z.object({ conversation: z.string(), limit: z.number().int().min(1).max(200).optional(), before: z.string().optional().describe("只看这个时间（ISO）之前的消息") }),
    handler: async (ctx, a) => {
      requireContextOpen("chats", "读会话");
      const t = await findThread(ctx.app, a.conversation.replace(/^conv:/, ""));
      if (!t) throw new HttpError(404, `会话不存在：${a.conversation}`);
      // The chat this run is answering (and its other topics) reads like the caller's own: they are in it.
      const readers = readersFor(ctx), reader = readerOf(ctx);
      const answering = readers.length === 1 && (await inAnsweredChat(ctx.app, await runThread(ctx), t.id) || (!!reader && await readerConversation(ctx.app, reader, t.id)));
      if (!answering && ctx.spaces && !ctx.spaces.includes(t.spaceId)) throw new HttpError(403, `本次任务不能访问空间 ${t.spaceId} 的会话`);
      if (!answering && (readers.length === 1 ? t.userId !== ctx.userId && ctx.userId !== "owner" : !await seqEvery(readers, user => canReadThread(ctx.app, user, t))))
        throw new HttpError(403, "不能读别人的会话");
      let msgs = await threadMessages(ctx.app, t.id, { limit: a.limit ?? 30, before: a.before });
      // Someone else's talk in a chat of theirs: from where their Feishu history starts, when that is known (auth/chat-readers.ts).
      const since = answering && reader && t.userId !== reader && t.key ? (await readerChats(ctx.app, reader)).get(t.key.split("#")[0]!) : undefined;
      if (since != null) msgs = msgs.filter((m) => Date.parse(m.createdAt) >= since);
      await recordReadMessages(ctx.app, ctx.runId, t.spaceId, msgs, t);
      const head = await visibleRefText(ctx, describeThread(t, ctx.app.config.timezone));
      const who = (m: (typeof msgs)[number]) => m.role === "user" ? "本人" : handedReportAgent(m.meta) ? `${handedReportAgent(m.meta)} 交回的报告` : m.meta.replacedBy ? `助理（换下的一版，以 msg:${m.meta.replacedBy} 为准）` : "助理";
      // Answers' citations as they read now (sources/cite-anchors.ts): moved lines followed, changed or gone ones marked.
      let flagged = false;
      const said = async (m: (typeof msgs)[number]) => {
        const text = await visibleRefText(ctx, m.text);
        if (m.role !== "assistant") return text;
        const t = await citeText(ctx.app, `msg:${m.id}`, text, { footer: false });
        flagged ||= t !== text && /（材料已[改删]）/.test(t);
        return t;
      };
      const body = (await seqMap(msgs, async (m) => `[${localStamp(m.createdAt, ctx.app.config.timezone)}] ${who(m)}（msg:${m.id}）：${truncate(await said(m), 2000)}`)).join("\n\n");
      return `${head}\n\n${body}${flagged ? "\n\n（回答里标“材料已改 / 材料已删”的引用，引用时的内容用 read_source 读：source 填那个材料 id，as_cited=\"msg:<那条回答的 id>\"）" : ""}`;
    },
  });
}

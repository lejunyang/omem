import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { relatedIds } from "../../../core/spaces.ts";
import { truncate, webBase, webLink } from "../../../core/util.ts";
import { upsertItem } from "../../../context/items/store.ts";
import { dueCards, getCard, reviewCard, studyStats } from "../../learn/cards.ts";
import { canWrite, OWNER, personalSpaceId, scopeFor, turnSpaceFor } from "../../../core/users.ts";
import { remember } from "../../../context/memory/store.ts";
import { hitLabel } from "../../../context/search/present.ts";
import { planFor } from "../../../context/search/plan/layers.ts";
import { search } from "../../../context/search/search.ts";
import { entryResolver } from "../../../context/sources/shared/access.ts";
import { hitFilter, visibleHits } from "../../../kernel/identity/visibility.ts";
import { updateThread, type Thread } from "../../../kernel/agent/session/threads.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { Command } from "./types.ts";

async function nextCard(app: App, thread: Thread, userId: string, goalId: string | undefined, done: number): Promise<string> {
  const [card] = await dueCards(app, { userId, goalId }, 1);
  if (!card) {
    await updateThread(app, thread.id, { settings: { review: null } });
    return done ? `复习完了，本次 ${done} 张，暂时没有到期的卡。` : "现在没有到期的卡片。";
  }
  const left = (await studyStats(app, { userId, goalId })).due;
  await updateThread(app, thread.id, { settings: { review: { cardId: card.id, stage: "front", goalId, done } } });
  return `**${card.front}**\n\n（还有 ${left} 张。先想一想，回复任意内容看答案；/review stop 结束）`;
}

/**
 * While a review is running in this thread, plain replies drive it instead of
 * going to the assistant. Returns null when no review is active.
 */
export async function reviewReply(app: App, thread: Thread, text: string, userId: string): Promise<string | null> {
  if (!moduleEnabled("learn")) return null;
  const r = thread.settings.review;
  if (!r) return null;
  const card = await getCard(app, r.cardId);
  if (card.userId !== userId) return null;
  const t = text.trim();
  if (r.stage === "front") {
    await updateThread(app, thread.id, { settings: { review: { ...r, stage: "rate" } } });
    return `${card.back}\n\n记得怎么样？回复 1 忘了 · 2 很吃力 · 3 记得 · 4 很轻松`;
  }
  const m = /^[1-4]$/.exec(t);
  if (!m) return "回复 1～4 给这张卡打分，或 /review stop 结束复习。";
  await reviewCard(app, r.cardId, Number(t) as 1 | 2 | 3 | 4, userId);
  return nextCard(app, thread, userId, r.goalId, r.done + 1);
}

export const knowledgeCommands: Record<string, Command> = {
  remember: {
    usage: "/remember <内容>",
    help: "直接记一条记忆（不经过助理）",
    run: async ({ app, thread, args, inb }) => {
      if (!moduleEnabled("memory")) return "模块 memory 已关闭";
      if (!args.trim()) return "用法：/remember 内容";
      if (!await canWrite(app, inb.userId, thread.spaceId)) return "你在这个空间没有写入权限。";
      const m = await remember(app, { spaceId: thread.spaceId, kind: "fact", content: args.trim(), createdBy: "user", sourceRefs: [`conv:${thread.id}`], userId: inb.userId !== OWNER ? inb.userId : null });
      return `已记住（${m.id}）。`;
    },
  },
  todo: {
    usage: "/todo <事项>",
    help: "直接记一条待办",
    run: async ({ app, thread, args, inb }) => {
      if (!args.trim()) return "用法：/todo 事项";
      if (!await canWrite(app, inb.userId, thread.spaceId)) return "你在这个空间没有写入权限。";
      const i = await upsertItem(app, undefined, { spaceId: thread.spaceId, kind: "todo", title: args.trim(), sourceRefs: [`conv:${thread.id}`], userId: inb.userId }, "user");
      return `已加待办（${i.id}）。`;
    },
  },
  search: {
    usage: "/search <关键词>",
    help: "直接检索知识库（不经过助理）",
    run: async ({ app, thread, args, inb }) => {
      if (!args.trim()) return "用法：/search 关键词";
      const space = await turnSpaceFor(app, inb.userId, thread.spaceId);
      const spaces = await scopeFor(app, inb.userId, [...new Set([space, ...await relatedIds(app, space), personalSpaceId(inb.userId)])]) ?? [];
      // Sources this person may not see are left out; share entries they may read are searched for them (search works
      // them out) and checked through the entry's space (docs/v2/restructure/proposals.md §2.5).
      const entryOf = entryResolver(app);
      const hits = await visibleHits(app, inb.userId, await search(app, args.trim(), { ...await planFor(app, { spaceId: space }), userId: inb.userId, spaces, limit: 8, visible: await hitFilter(app, inb.userId, entryOf), entries: true }), entryOf);
      // A share entry: its target space and src:<entry id>; one whose Feishu access is not known yet, its title and the hint only.
      const where = async (h: (typeof hits)[number]) => h.type === "chunk" && h.sourceId && await entryOf(h.sourceId)
        ? `[${h.spaceId}] src:${h.sourceId}${h.access !== "check" && h.lineStart ? `:${h.lineStart}` : ""}「${h.title}」`
        : `${h.spaceId !== space && h.type !== "page" ? `[${h.spaceId}] ` : ""}${h.type === "page" ? `页面 ${h.path}` : h.sourceId ? `${h.uri ?? h.title}${h.lineStart ? `:${h.lineStart}` : ""}` : `${hitLabel(h)}${h.type === "memory" ? ` ${h.id}` : `「${h.title}」`}`}`;
      return hits.length
        ? (await seqMap(hits, async (h, i) => `${i + 1}. ${await where(h)}\n   ${truncate(h.snippet.replace(/\s+/g, " "), 120)}`)).join("\n")
        : "没有命中。";
    },
  },
  review: {
    usage: "/review [目标id|stop]",
    help: "在聊天里复习到期的卡片：看题 → 回任意内容看答案 → 回 1～4 打分",
    run: async ({ app, thread, args, inb }) => {
      if (!moduleEnabled("learn")) return "学习模块已关闭";
      const arg = args.trim();
      if (thread.settings.review && (await getCard(app, thread.settings.review.cardId)).userId !== inb.userId) return "请在自己的会话里复习。";
      if (arg === "stop") {
        const done = thread.settings.review?.done ?? 0;
        await updateThread(app, thread.id, { settings: { review: null } });
        return `已结束复习，本次复习了 ${done} 张。`;
      }
      return nextCard(app, thread, inb.userId, arg || undefined, 0);
    },
  },
  复盘: {
    usage: "/复盘",
    help: "在网页另开一段对话复盘最近问答；在飞书回复某条回答发此指令，可选中那一轮",
    run: async ({ app, thread, args, inb }) => {
      const lark = inb.channel === "lark" || inb.channel?.startsWith("lark:");
      if (inb.userId !== OWNER || inb.asker || inb.speaker || inb.fromAsk || inb.meta) return "只有本人可以复盘对话。";
      if (args) return "用法：/复盘。要选某一轮，请回复那条助手回答。";
      if (lark && !webBase(app)) return "请先在设置 → 渠道填写 omem 的网页地址，再发 /复盘。";
      const { startConversationReview } = await import("../conversation-review.ts");
      let conversationId = thread.id;
      let runId: string | undefined;
      const quote = inb.quote?.messageId;
      if (lark && quote) {
        const sent = await one<{ run_id: string }>(app.db, "select run_id from lark_sent where message_id = ? and chat_id = ? and purpose = 'answer' and run_id is not null", quote, inb.chatId ?? "");
        runId = sent?.run_id ?? (await one<{ run_id: string }>(app.db, `select m.run_id from messages m join conversations c on c.id = m.conversation_id
          where m.role = 'assistant' and m.run_id is not null and (c.external_id = ? or substr(c.external_id, 1, length(?) + 1) = ? || '#')
            and json_extract(m.meta,'$.larkMessageId') = ? limit 1`, inb.chatId ?? "", inb.chatId ?? "", inb.chatId ?? "", quote))?.run_id;
        const origin = runId && (await one<{ id: string }>(app.db, "select json_extract(input,'$.conversationId') id from runs where id = ? and kind = 'ask'", runId))?.id;
        if (!origin) return "没找到这条回答的问答记录。请回复要复盘的助手回答，或到运行页打开复盘。";
        conversationId = origin;
      }
      const review = await startConversationReview(app, OWNER, conversationId, { runId });
      return `已新建私人复盘对话。[在网页继续](${webLink(app, `#/ask/${review.id}`)})`;
    },
  },
};

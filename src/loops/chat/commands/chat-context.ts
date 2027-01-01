import type { App } from "../../../core/app.ts";
import { chatContextOf, chatSettings, findThread, setChatSettings, type ChatContext, type Thread } from "../../../kernel/agent/session/threads.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { pickedSection } from "../../../context/wiki/outline/asked.ts";
import { chatWatch } from "../channel-points.ts";
import { chatKey, refuse, type Command } from "./types.ts";

const CONTEXT_WORDS: Record<string, ChatContext> = {
  群共用: "chat", chat: "chat",
  按话题: "topic", topic: "topic", 默认: "topic",
  话题独立: "isolated", isolated: "isolated",
};
export const CONTEXT_LABEL: Record<ChatContext, string> = {
  chat: "群共用：群里和各个话题共用一个会话",
  topic: "按话题（默认）：每个话题一个会话，仍带上群里最近的消息",
  isolated: "话题独立：每个话题一个会话，只看话题里的消息",
};
const REPLY_WORDS: Record<string, "flat" | "topic"> = { 平铺: "flat", flat: "flat", 默认: "flat", 话题: "topic", topic: "topic" };
export const REPLY_LABEL = { flat: "平铺（默认）：在群里引用原消息回复", topic: "话题：以原消息为根开话题，回复在话题里" } as const;

/** Feishu's topic groups (chat_mode topic): every message is a topic, so every answer is in one. */
// Whether a group is a topic group is the channel's to say; with its module off nothing is one.
const topicGroup = async (app: App, chatId: string) => !!await chatWatch("lark")?.topicGroup?.(app, chatId);

/** What this turn of the conversation reads besides itself: the chat's recent lines, the topic's, or none. */
function contextLine(t: Thread, ctx: ChatContext, group: boolean) {
  if (!group) return "";
  const inTopic = (t.key ?? "").includes("#");
  if (t.settings.isolatedTopic) return "每轮带上：只有本会话自己的消息（/topic 开的独立话题）";
  if (!inTopic) return ctx === "chat" ? "每轮带上：群里最近的消息（各话题里的也在内）" : "每轮带上：群里最近的消息";
  return ctx === "isolated" ? "每轮带上：这个话题里的消息" : "每轮带上：这个话题里的消息，和群里最近的消息";
}

export const chatContextCommands: Record<string, Command> = {
  guest: {
    usage: "/guest [档案名|off]",
    help: "本人查看、设置或清除当前飞书群的访客档案",
    run: async ({ app, thread, args, inb }) => {
      if (!await isOwner(app, inb.userId)) return refuse("只有本人可以设置访客档案。");
      if (!thread.key || thread.channel.split(":")[0] !== "lark" || !inb.isGroup) return refuse("请在飞书群里使用 /guest。");
      const chatId = chatKey(thread);
      if (!args) return `本群的访客档案：${(await chatSettings(app, thread.channel, chatId)).guestSpec ?? "未设置"}。`;
      const guestSpec = args === "off" ? undefined : args;
      await setChatSettings(app, thread.channel, chatId, { guestSpec });
      return guestSpec ? `本群的访客提问由 ${guestSpec} 回答。` : "已清除本群的访客档案。";
    },
  },
  section: {
    chain: "sets",
    usage: "/section [栏目名|空间id/栏目名|off]",
    help: "查看或指定这里先看 Wiki 的哪个栏目：对话开头列的材料先从这一栏里挑",
    run: async ({ app, thread, args, inb }) => {
      if (!thread.key) return refuse("网页会话不用指定，直接说要看哪一栏。");
      const chatId = chatKey(thread), asked = args.trim();
      if (!asked) {
        const { section } = await chatSettings(app, thread.channel, chatId);
        if (!section) return "还没有指定栏目，开头列的材料从全部里挑。用法：/section 栏目名。";
        const found = await pickedSection(app, inb.userId, section).catch(() => null);
        return found ? `开头列的材料先从栏目「${found.name}」（${found.ref}）里挑。/section off 取消。` : "指定过一栏，它现在没有了，或者你看不到。/section off 取消。";
      }
      if (asked === "off") {
        await setChatSettings(app, thread.channel, chatId, { section: undefined });
        return "已取消，开头列的材料从全部里挑。";
      }
      const found = await pickedSection(app, inb.userId, asked, thread.spaceId).catch((e: Error) => refuse(`${e.message}。`));
      if ("refused" in found) return found;
      await setChatSettings(app, thread.channel, chatId, { section: found.ref });
      return `之后这里的对话，开头列的材料先从栏目「${found.name}」里挑，别处的照样有。`;
    },
  },
  context: {
    chain: "sets",
    usage: "/context [群共用|按话题|话题独立]（也可写 chat|topic|isolated）",
    help: "查看这里的上下文怎么分：话题和群共用一个会话、每个话题一个会话，或话题只看自己的消息",
    run: async ({ app, thread, args, inb }) => {
      if (!thread.key) return refuse("网页会话没有群和话题之分。");
      const chatId = chatKey(thread);
      const v = args.trim();
      if (v) {
        const next = CONTEXT_WORDS[v];
        if (!next) return refuse(`用法：/context 群共用（chat）、/context 按话题（topic）或 /context 话题独立（isolated）`);
        // The default is stored as nothing; an older /mode value goes with the new choice.
        await setChatSettings(app, thread.channel, chatId, { context: next === "topic" ? undefined : next, mode: undefined });
        return `已改为${CONTEXT_LABEL[next]}。下一条消息起生效。`;
      }
      const t = (await findThread(app, thread.id))!;
      const cs = await chatSettings(app, t.channel, chatId);
      const ctx = chatContextOf(cs);
      const idle = cs.idleHours ?? app.config.sessions.idleHours;
      return [
        `会话 ${t.id}「${t.title || "(无标题)"}」${(t.key ?? "").includes("#") ? " · 在话题里" : ""}`,
        `规则：${CONTEXT_LABEL[ctx]}`,
        contextLine(t, ctx, inb.isGroup ?? !!t.settings.group),
        t.settings.links?.length ? `关联会话（/link）：${t.settings.links.join(", ")}` : "",
        t.summary ? `摘要：${t.summary.length} 字（/summary 查看）` : "摘要：还没有",
        `空闲换新会话：${idle ? `${idle} 小时（/idle 修改）` : "不自动换（/idle 修改）"}`,
        `回复方式：${REPLY_LABEL[cs.reply ?? "flat"]}（/mode 修改）`,
        "改规则：/context 群共用（chat）、/context 按话题（topic）或 /context 话题独立（isolated）",
      ].filter(Boolean).join("\n");
    },
  },
  mode: {
    chain: "sets",
    usage: "/mode [平铺|话题]（也可写 flat|topic）",
    help: "飞书里怎么回复：在群里引用原消息（平铺），还是以原消息开话题回复在话题里",
    run: async ({ app, thread, args }) => {
      if (!thread.key || !thread.channel.startsWith("lark")) return refuse("只有飞书群聊和机器人私聊可以设置回复方式。");
      const chatId = chatKey(thread);
      const cs = await chatSettings(app, thread.channel, chatId);
      if (await topicGroup(app, chatId)) return refuse("这是话题群：每条消息本身就是话题，回复总在话题里，不用设置。");
      const v = args.trim();
      if (!v) return `回复方式：${REPLY_LABEL[cs.reply ?? "flat"]}。用法：/mode 平铺（flat）或 /mode 话题（topic）；上下文怎么分用 /context。`;
      const next = REPLY_WORDS[v];
      if (!next) {
        const hint = v === "chat" ? "；话题和群共用会话改用 /context 群共用" : v === "isolated" ? "；话题只看自己的消息改用 /context 话题独立" : "";
        return refuse(`用法：/mode 平铺（flat）或 /mode 话题（topic）${hint}`);
      }
      await setChatSettings(app, thread.channel, chatId, { reply: next === "flat" ? undefined : next });
      return next === "topic"
        ? "之后在这里直接发的消息，回复都开话题回在话题里；话题里接着说，上下文按 /context 的规则。命令的回执仍直接回。"
        : "之后在这里直接发的消息，回复都在群里引用原消息；在话题里发的仍回在话题里。";
    },
  },
};

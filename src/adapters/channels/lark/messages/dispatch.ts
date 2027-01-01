import { setImmediate as yieldLoop } from "node:timers/promises";
import { dbStart, dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { emitChannelEvents, type ChannelEvent } from "../../../../kernel/channels/events.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { claimMessage, messageClaims, singleReply } from "../../../../kernel/runs/handling.ts";
import { currentBot } from "../bot-context.ts";
import { botRuleMessage } from "../bot/rule-events.ts";
import type { Inbound } from "../bot/messages.ts";
import type { ChatKind } from "../personal/chats.ts";
import { mentionIds, messageText, type LarkMessage } from "./lark-messages.ts";
import { mentionCandidate, queueMemberMention, queueMention } from "./lark-mentions.ts";
import { larkOwnerOpenId, postedByOmem } from "./lark-send.ts";
import { answeredDirectly, routeWatchedMessages, watchReplyWindow } from "./lark-watch.ts";

// 按到达路分发。sync 同步调用，start 启动后继续，await 等这一步完成。
export const LARK_DISPATCH_ORDER = {
  bot: [
    ["mention", "sync"], ["situation", "await"], ["groupAnswer", "await"],
    ["situationQuestion", "await"], ["direct", "sync"], ["rules", "start"], ["watch", "await"],
  ],
  personal: [["watch", "await"], ["ruleEvents", "await"], ["rules", "start"], ["mention", "sync"]],
  member: [["watch", "await"], ["mention", "await"]],
  search: [["mention", "sync"]],
} as const;

// 关注抛错时，机器人也要在 finally 里等同一个规则判断结束后再唤醒“有人找你”。
export type GroupDispatch = { addressed: boolean; ruled: Promise<void> | null; supervisorThreadId?: string };

type Bot = {
  route: "bot";
  message: Inbound;
  result: GroupDispatch;
  keeps: boolean;
  main: boolean;
  asksBot: boolean;
  reviewCommand: boolean;
  botOpenId: string | null;
  who: (m: Inbound) => string | null | Promise<string | null>;
  groupName: (chatId: string) => string;
  capture: (m: Inbound) => unknown;
  situation: () => Promise<void>;
  groupAnswer: () => Promise<boolean>;
  situationQuestion: () => Promise<boolean>;
  supervisorTopic: (m: Inbound) => string | undefined | Promise<string | undefined>;
  answersHumanGroupAsk: (app: App, userId: string | null) => boolean;
  markAddressed: (app: App, key: string) => unknown;
  rules: (event?: ChannelEvent) => Promise<void>;
};

// 采集保留会话里的整批消息。是否 @ 机器人要到本人采集构造规则事件时才核实。
type Batch = { chatId: string; name: string; messages: LarkMessage[]; userId: string };
type Personal = Batch & {
  route: "personal";
  kind: ChatKind;
  owner: string | undefined;
  ruleEvents: () => Promise<ChannelEvent[]>;
};
// `kept`: the messages stored from this capture; `listened`: the group is in someone's 关注.
type Member = Batch & { route: "member"; kind: "p2p" | "group"; kept: LarkMessage[]; listened: boolean };
type Search = Batch & { route: "search"; owner: string };

type Order = typeof LARK_DISPATCH_ORDER;
type Step = Order[keyof Order][number];

// 步骤返回 false 时结束分发。start：起了就往下走，只等它头一段（登记正在判断的消息）；其余做完才到下一步。
async function inOrder<K extends Step[0]>(order: readonly (readonly [K, Step[1]])[], steps: Record<K, () => void | false | Promise<unknown>>) {
  for (const [entry, mode] of order) {
    if (mode === "start") await dbStart(steps[entry]);
    else if (await steps[entry]() === false) return;
  }
}

export async function dispatchLarkMessages(app: App, d: Bot | Personal | Member | Search) {
  const single = app.config && singleReply(app) && (d.route === "bot" || (d.route !== "member" && d.userId === (await hostAccount(app)).userId));
  if (d.route === "bot") {
    const { message: m, keeps, asksBot, reviewCommand, result } = d;
    const watched = { id: m.messageId, time: m.createTime, sender: m.senderName, senderId: m.senderId,
      text: m.text, topicId: m.topicId, mentions: m.mentions };
    const userId = single ? (await hostAccount(app)).userId : null;
    let event: ChannelEvent | undefined;
    let claimed = false;
    let answered = false;
    const order = single ? LARK_DISPATCH_ORDER.bot.map(([step, mode]) => [step, step === "direct" ? "await" : mode] as const) : LARK_DISPATCH_ORDER.bot;
    return inOrder(order, {
      async mention() {
        // 入库成功后先排“有人找你”，再安排整理。机器人自己的发言也要先入库。
        if (keeps) await d.capture(m);
        if (postedByOmem(m.messageId)) return false;
      },
      situation() {
        if (!m.fromApp) return d.situation();
      },
      async groupAnswer() {
        if (userId) {
          const lease = await messageClaims(app, { channel: "lark", userId, messageId: m.messageId, entry: "direct" }).lease();
          if (lease?.status === "done" && lease.actor !== "direct") {
            const user = await d.who(m);
            answered = !user || user === userId;
            if (answered) return;
          }
        }
        if (d.main && !m.fromApp && (m.parentId || m.rootId || m.topicId))
          return d.groupAnswer().then(taken => { claimed = taken; });
      },
      situationQuestion() {
        if (!answered && !claimed && asksBot && !reviewCommand && !m.fromApp)
          return d.situationQuestion().then(taken => { claimed = taken; });
      },
      async direct() {
        if (!claimed && !answered) {
          result.supervisorThreadId = await d.supervisorTopic(m);
          result.addressed = asksBot || !!result.supervisorThreadId || (reviewCommand && keeps && !m.quote?.messageId && !m.mentions.length);
        }
        if (claimed || (result.addressed && !m.fromApp && d.answersHumanGroupAsk(app, await d.who(m)))) {
          if (userId) await claimMessage(app, userId, m.messageId, { direct: true });
          await d.markAddressed(app, `lark:${m.messageId}`);
          if (keeps) await answeredDirectly(app, m.chatId, m.messageId);
          return false;
        }
        if (!keeps) return false;
        if (userId && m.senderId !== d.botOpenId) {
          const bot = currentBot(), owner = larkOwnerOpenId(app, bot);
          const e = await botRuleMessage(app, bot, m, d.groupName(m.chatId), owner);
          event = e;
          const mention = !m.mentionsBot && await mentionCandidate(app, "group", {
            message_id: m.messageId, msg_type: m.type ?? "text", create_time: m.createTime, content: m.text,
            sender: { id: m.senderId, sender_type: m.fromApp ? "app" : "user" }, mentions: m.mentions.map(id => ({ id })),
          }, owner);
          // 规则模块关着时没有规则候选，认领按其余入口定。
          return Promise.resolve(dbTurn(() => extensions("replyCandidates")[0]?.(app, e)) ?? {}).then(async facts => {
            await claimMessage(app, userId, m.messageId, { ...facts, direct: e.message?.botWillAnswer, mention,
              watchMs: await watchReplyWindow(app, userId, m.chatId, watched, { botOpenId: d.botOpenId }) });
          });
        }
      },
      rules() {
        result.ruled = d.rules(event).catch(() => {});
        return result.ruled;
      },
      watch: () => routeWatchedMessages(app, m.chatId, d.groupName(m.chatId), [watched], { botOpenId: d.botOpenId }),
    });
  }

  const { chatId, name, messages } = d;
  if (d.route === "search") return inOrder(LARK_DISPATCH_ORDER.search, {
    async mention() {
      if (single) for (const m of messages) {
        if (await mentionCandidate(app, "group", m, d.owner)) await claimMessage(app, d.userId, m.message_id, { mention: true });
      }
      await queueMention(app, { id: chatId, name, kind: "group" }, messages, d.owner, { ahead: true });
    },
  });

  const watched = messages.map(m => ({
    id: m.message_id, time: m.create_time, sender: m.sender?.name ?? m.sender?.id ?? "?",
    senderId: m.sender?.id, text: messageText(m), topicId: m.thread_id, mentions: mentionIds(m),
  }));
  if (d.route === "member") return inOrder(LARK_DISPATCH_ORDER.member, {
    watch() { if (d.listened) return routeWatchedMessages(app, chatId, name, watched); },
    mention: () => queueMemberMention(app, d.userId, { id: chatId, name, kind: d.kind }, d.kept, true),
  });

  let events: ChannelEvent[] | null;
  const [watch, ruleEvents, ...rest] = LARK_DISPATCH_ORDER.personal;
  return inOrder(single ? [ruleEvents, watch, ...rest] : LARK_DISPATCH_ORDER.personal, {
    watch: () => routeWatchedMessages(app, chatId, name, watched, { ownerId: d.owner }),
    ruleEvents: () => d.ruleEvents().catch(() => null).then(async batch => {
      events = batch;
      if (!single) return;
      const byId = new Map(batch?.map(e => [e.message?.id, e]));
      const choose = extensions("replyCandidates")[0];
      // Queuing the entire history as child turns would hold the parent's turn
      // until the last claim. Leave room for other writers between groups.
      let failure: { cause: unknown } | undefined;
      for (const [i, m] of messages.entries()) {
        if (i && i % 16 === 0) await yieldLoop();
        await dbTurn(async () => {
          const e = byId.get(m.message_id);
          const direct = e?.message?.botWillAnswer;
          const facts = e && !direct && choose ? await choose(app, e) : {};
          await claimMessage(app, d.userId, m.message_id, { ...facts, direct,
            watchMs: await watchReplyWindow(app, d.userId, chatId, watched[i], { ownerId: d.owner }),
            mention: await mentionCandidate(app, d.kind, m, d.owner) });
        }).catch(cause => { failure ??= { cause }; });
      }
      // As with the original parallel calls, a failed claim doesn't cancel the others.
      if (failure) throw failure.cause;
    }),
    // 发出整批事件时规则同步登记正在判断的消息，随后才唤醒提前找到的“有人找你”。
    rules() { if (events) return emitChannelEvents(app, events).catch(() => {}); },
    async mention() {
      const { kind } = d;
      if (kind === "p2p" || kind === "group" || kind === "topic")
        await queueMention(app, { id: chatId, name, kind: kind === "p2p" ? "p2p" : "group" }, messages, d.owner);
    },
  });
}

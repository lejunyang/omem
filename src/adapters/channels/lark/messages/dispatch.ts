import type { App } from "../../../../core/app.ts";
import { emitChannelEvents, type ChannelEvent } from "../../../../kernel/channels/events.ts";
import type { Inbound } from "../bot/messages.ts";
import type { ChatKind } from "../personal/chats.ts";
import { mentionIds, messageText, type LarkMessage } from "./lark-messages.ts";
import { queueMention } from "./lark-mentions.ts";
import { postedByOmem } from "./lark-send.ts";
import { answeredDirectly, routeWatchedMessages } from "./lark-watch.ts";

// 按到达路分发。sync 同步调用，start 启动后继续，await 等这一步完成。
export const LARK_DISPATCH_ORDER = {
  bot: [
    ["mention", "sync"], ["situation", "await"], ["groupAnswer", "await"],
    ["situationQuestion", "await"], ["direct", "sync"], ["rules", "start"], ["watch", "await"],
  ],
  personal: [["watch", "await"], ["ruleEvents", "await"], ["rules", "start"], ["mention", "sync"]],
  member: [["watch", "await"]],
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
  who: (m: Inbound) => string | null;
  groupName: (chatId: string) => string;
  capture: (m: Inbound) => void;
  situation: () => Promise<void>;
  groupAnswer: () => Promise<boolean>;
  situationQuestion: () => Promise<boolean>;
  supervisorTopic: (m: Inbound) => string | undefined;
  answersHumanGroupAsk: (app: App, userId: string | null) => boolean;
  markAddressed: (app: App, key: string) => void;
  rules: () => Promise<void>;
};

// 采集保留会话里的整批消息。是否 @ 机器人要到本人采集构造规则事件时才核实。
type Batch = { chatId: string; name: string; messages: LarkMessage[]; userId: string };
type Personal = Batch & {
  route: "personal";
  kind: ChatKind;
  owner: string | undefined;
  ruleEvents: () => Promise<ChannelEvent[]>;
};
type Member = Batch & { route: "member" };
type Search = Batch & { route: "search"; owner: string };

type Order = typeof LARK_DISPATCH_ORDER;
type Step = Order[keyof Order][number];

// 步骤返回 false 时结束分发。跳过的步骤不产生等待，搜 @我整段同步执行。
function inOrder<K extends Step[0]>(order: readonly (readonly [K, Step[1]])[], steps: Record<K, () => void | false | Promise<unknown>>) {
  let index = 0;
  function next(): void | Promise<void> {
    while (index < order.length) {
      const [entry, mode] = order[index++];
      const result = steps[entry]();
      if (result === false) return;
      if (mode === "await" && result) return result.then(next);
    }
  }
  return next();
}

export function dispatchLarkMessages(app: App, d: Bot | Personal | Member | Search) {
  if (d.route === "bot") {
    const { message: m, keeps, asksBot, reviewCommand, result } = d;
    let claimed = false;
    return inOrder(LARK_DISPATCH_ORDER.bot, {
      mention() {
        // 入库成功后先排“有人找你”，再安排整理。机器人自己的发言也要先入库。
        if (keeps) d.capture(m);
        if (postedByOmem(m.messageId)) return false;
      },
      situation() {
        if (!m.fromApp) return d.situation();
      },
      groupAnswer() {
        if (d.main && !m.fromApp && (m.parentId || m.rootId || m.topicId))
          return d.groupAnswer().then(taken => { claimed = taken; });
      },
      situationQuestion() {
        if (!claimed && asksBot && !reviewCommand && !m.fromApp)
          return d.situationQuestion().then(taken => { claimed = taken; });
      },
      direct() {
        if (!claimed) {
          result.supervisorThreadId = d.supervisorTopic(m);
          result.addressed = asksBot || !!result.supervisorThreadId || (reviewCommand && keeps && !m.quote?.messageId && !m.mentions.length);
        }
        if (claimed || (result.addressed && !m.fromApp && d.answersHumanGroupAsk(app, d.who(m)))) {
          d.markAddressed(app, `lark:${m.messageId}`);
          if (keeps) answeredDirectly(app, m.chatId, m.messageId);
          return false;
        }
        if (!keeps) return false;
      },
      rules() {
        result.ruled = d.rules().catch(() => {});
        return result.ruled;
      },
      watch: () => routeWatchedMessages(app, m.chatId, d.groupName(m.chatId), [{
        id: m.messageId, time: m.createTime, sender: m.senderName, senderId: m.senderId,
        text: m.text, topicId: m.topicId, mentions: m.mentions,
      }], { botOpenId: d.botOpenId }),
    });
  }

  const { chatId, name, messages } = d;
  if (d.route === "search") return inOrder(LARK_DISPATCH_ORDER.search, {
    mention() { queueMention(app, { id: chatId, name, kind: "group" }, messages, d.owner, { ahead: true }); },
  });

  const watched = messages.map(m => ({
    id: m.message_id, time: m.create_time, sender: m.sender?.name ?? m.sender?.id ?? "?",
    senderId: m.sender?.id, text: messageText(m), topicId: m.thread_id, mentions: mentionIds(m),
  }));
  if (d.route === "member") return inOrder(LARK_DISPATCH_ORDER.member, {
    watch: () => routeWatchedMessages(app, chatId, name, watched),
  });

  let events: ChannelEvent[] | null;
  return inOrder(LARK_DISPATCH_ORDER.personal, {
    watch: () => routeWatchedMessages(app, chatId, name, watched, { ownerId: d.owner }),
    ruleEvents: () => d.ruleEvents().catch(() => null).then(batch => { events = batch; }),
    // 发出整批事件时规则同步登记正在判断的消息，随后才唤醒提前找到的“有人找你”。
    rules() { if (events) return emitChannelEvents(app, events).catch(() => {}); },
    mention() {
      const { kind } = d;
      if (kind === "p2p" || kind === "group" || kind === "topic")
        queueMention(app, { id: chatId, name, kind: kind === "p2p" ? "p2p" : "group" }, messages, d.owner);
    },
  });
}

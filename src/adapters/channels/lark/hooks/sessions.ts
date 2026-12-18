import { larkConfig } from "../module/config.ts";
import { HttpError } from "../../../../core/util.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { readsSince } from "../docs/lark-knowledge.ts";
import { answersHumanGroupAsk, emptyGuestSpace, guestSpaces, ownerInChatKnown, takeSituationGuestAsk } from "../bot/lark-guest.ts";
import { larkThread } from "../channel/thread.ts";
import { botOfChannel, withBot } from "../bot-context.ts";
import { prefilterBatch } from "../messages/lark-watch.ts";
import { endCot } from "../cards/lark-cot.ts";

extend("lark", "batchScreens", { channel: "lark", screen: (app, conversationId, batch, signal, log) => prefilterBatch(app, conversationId, batch, signal, log) });
extend("lark", "runBubbles", { channel: "lark", end: (app, runId, opts) => endCot(app, runId, opts) });

extend("lark", "guestPolicy", {
  channel: "lark",
  spaces: (app, groupSpace) => guestSpaces(app, groupSpace),
  emptySpace: (app) => emptyGuestSpace(app),
  takeAsk: (app, senderId, messageId) => takeSituationGuestAsk(app, senderId, messageId),
  answersGroupAsk: (app, userId) => answersHumanGroupAsk(app, userId),
  ownerInChat: (app, chatId) => ownerInChatKnown(app, chatId),
  fullAccess: (app) => larkConfig(app).guests.fullAccess,
});

extend("lark", "knowledgeReads", { channel: "lark", readsSince });

extend("lark", "threadContext", { channel: "lark", thread: larkThread });

// Runs and separated topics speak as the bot their conversation belongs to (bot-context.ts).
// A send that must arrive while the bot has no instance fails as larkClientFor does when the bot is not connected.
extend("lark", "channelScope", {
  channel: "lark",
  within: (channel, fn) => withBot(botOfChannel(channel), fn),
  unreachable: (channel) => {
    const bot = botOfChannel(channel);
    return new HttpError(503, bot === "main" ? "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务" : `飞书机器人 ${bot} 未连接`);
  },
});

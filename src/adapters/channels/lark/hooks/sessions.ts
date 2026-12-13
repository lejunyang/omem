import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { readsSince } from "../docs/lark-knowledge.ts";
import { answersHumanGroupAsk, emptyGuestSpace, guestSpaces, takeSituationGuestAsk } from "../bot/lark-guest.ts";
import { larkThread } from "../channel/thread.ts";
import { botOfChannel, withBot } from "../bot-context.ts";

extend("lark", "guestPolicy", {
  channel: "lark",
  spaces: (app, groupSpace) => guestSpaces(app, groupSpace),
  emptySpace: (app) => emptyGuestSpace(app),
  takeAsk: (app, senderId, messageId) => takeSituationGuestAsk(app, senderId, messageId),
  answersGroupAsk: (app, userId) => answersHumanGroupAsk(app, userId),
});

extend("lark", "knowledgeReads", { channel: "lark", readsSince });

extend("lark", "threadContext", { channel: "lark", thread: larkThread });

// Runs and separated topics speak as the bot their conversation belongs to (bot-context.ts).
extend("lark", "channelScope", { channel: "lark", within: (channel, fn) => withBot(botOfChannel(channel), fn) });

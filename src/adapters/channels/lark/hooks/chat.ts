import { larkConfig } from "../module/config.ts";
import { registerAssistantChannel, registerChatWatch, registerChatModelCard } from "../../../../loops/chat/channel-points.ts";
import { saveConfig } from "../../../../core/config.ts";
import { one } from "../../../../core/db.ts";
import { larkBotInfo } from "../messages/lark-send.ts";
import { checkLarkApp, saveLarkSecret, registerLarkBot } from "../lark-setup.ts";
import { watchChat, unwatchChat } from "../messages/lark-watch.ts";
import { modelCard } from "../bot/lark-model-card.ts";
import { chatContext } from "../bot/lark-bots.ts";

registerAssistantChannel("lark", {
  id: "lark",
  label: "飞书",
  enabled: app => larkConfig(app).enabled,
  main: app => {
    const { appId, enabled } = larkConfig(app);
    return appId ? { appId, enabled } : null;
  },
  bindings: app => structuredClone(larkConfig(app).bots),
  async saveBindings(app, bindings) {
    const next = structuredClone(app.config);
    Object.assign(next, { lark: { ...larkConfig(app), bots: bindings } });
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
  },
  botInfo: ref => larkBotInfo(ref),
  checkApp: (appId, appSecret, request) => checkLarkApp(appId, appSecret, request),
  saveSecret: (home, credentials) => saveLarkSecret(home, credentials),
  async startBot(app, ref) {
    const { startLarkBot } = await import("../bot/lark-bot.ts");
    await startLarkBot(app, ref);
  },
  registerBot: options => registerLarkBot(options),
});

registerChatWatch("lark", { channel: "lark", watch: watchChat, unwatch: unwatchChat,
  topicGroup: async (app, chatId) => !!await one(app.db, "select 1 from lark_cursors where chat_id = ? and chat_mode = 'topic'", chatId),
  // With chatContext's default channel (`lark`) also for another bot's conversation, as front-separate.ts read it before.
  chatContext: (app, chatId, topicId) => chatContext(app, chatId, topicId) });
registerChatModelCard("lark", { channel: "lark", modelCard });

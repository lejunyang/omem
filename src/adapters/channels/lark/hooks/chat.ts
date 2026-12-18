import { larkConfig } from "../module/config.ts";
import { registerAssistantChannel, registerChatWatch, registerChatModelCard } from "../../../../loops/chat/channel-points.ts";
import { saveConfig } from "../../../../core/config.ts";
import { one } from "../../../../core/db.ts";
import { onModuleSync } from "../../../../kernel/modules/sync.ts";
import { larkBotInfo } from "../messages/lark-send.ts";
import { checkLarkApp, saveLarkSecret, registerLarkBot } from "../lark-setup.ts";
import { watchChat, unwatchChat } from "../messages/lark-watch.ts";
import { modelCard } from "../bot/lark-model-card.ts";
import { chatContext } from "../bot/lark-bots.ts";
import { registerLegacyCard, type LegacyCard } from "../cards/legacy-cards.ts";

registerAssistantChannel("lark", {
  id: "lark",
  label: "飞书",
  enabled: app => larkConfig(app).enabled,
  main: app => {
    const { appId, enabled } = larkConfig(app);
    return appId ? { appId, enabled } : null;
  },
  bindings: app => structuredClone(larkConfig(app).bots),
  saveBindings(app, bindings) {
    const next = structuredClone(app.config);
    Object.assign(next, { lark: { ...larkConfig(app), bots: bindings } });
    saveConfig(next, app.home);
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
  topicGroup: (app, chatId) => !!one(app.db, "select 1 from lark_cursors where chat_id = ? and chat_mode = 'topic'", chatId),
  // With chatContext's default channel (`lark`) also for another bot's conversation, as front-separate.ts read it before.
  chatContext: (app, chatId, topicId) => chatContext(app, chatId, topicId) });
registerChatModelCard("lark", { channel: "lark", modelCard });

// Backend, model and effort can be changed repeatedly, repainting this same card each time.
// Keep the model purpose on its existing callback until questions support that interaction.
export const modelLegacyCard: LegacyCard = { purpose: "model", convert: () => null, click: (_row, action) => action };
let undo: (() => void) | undefined;
onModuleSync(enabled => {
  undo?.();
  undo = enabled.some(m => m.id === "lark") ? registerLegacyCard(modelLegacyCard) : undefined;
});

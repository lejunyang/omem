import { registerAssistantChannel } from "../../../../loops/chat/channel-points.ts";
import { larkBotInfo } from "../messages/lark-send.ts";
import { checkLarkApp, saveLarkSecret, registerLarkBot } from "../lark-setup.ts";

registerAssistantChannel("lark", {
  id: "lark",
  label: "飞书",
  botInfo: ref => larkBotInfo(ref),
  checkApp: (appId, appSecret, request) => checkLarkApp(appId, appSecret, request),
  saveSecret: (home, credentials) => saveLarkSecret(home, credentials),
  async startBot(app, ref) {
    const { startLarkBot } = await import("../bot/lark-bot.ts");
    await startLarkBot(app, ref);
  },
  registerBot: options => registerLarkBot(options),
});

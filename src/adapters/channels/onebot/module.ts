import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const onebotModule: ModuleManifest = {
  id: "onebot",
  label: "OneBot",
  config: { schema: channelsFields.onebot.unwrap(), section: "channels" },
  // Background service only, not on a backup-only instance (kernel/base/node-mode.ts), and only while `onebot.enabled`.
  async start({ app, background }) {
    if (!background || (await import("../../../kernel/base/node-mode.ts")).backupOnly(app) || !app.config.onebot.enabled) return;
    const { startOneBot } = await import("./onebot.ts");
    startOneBot(app).catch((e) => console.warn("[omem] OneBot 启动失败：", e.message));
  },
};

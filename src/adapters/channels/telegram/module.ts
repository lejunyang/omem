import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const telegramModule: ModuleManifest = {
  id: "telegram",
  label: "Telegram",
  config: { schema: channelsFields.telegram.unwrap(), section: "channels" },
  // Background service only, not on a backup-only instance (kernel/base/node-mode.ts), and only while `telegram.enabled`.
  async start({ app, background }) {
    if (!background || (await import("../../../kernel/base/node-mode.ts")).backupOnly(app) || !app.config.telegram.enabled) return;
    const { startTelegram } = await import("./telegram.ts");
    startTelegram(app).catch((e) => console.warn("[omem] Telegram 启动失败：", e.message));
  },
};

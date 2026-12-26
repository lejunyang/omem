import { dbTurn, dbBegun } from "../../../kernel/db/turn.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const telegramModule: ModuleManifest = {
  id: "telegram",
  label: "Telegram",
  // The bot token is in the variable `tokenEnv` names: kept out of sandboxed runs, the module on or off.
  config: { schema: channelsFields.telegram.unwrap(), section: "channels", fields: { "": { owner: true } }, secretEnvKeys: ["tokenEnv"] },
  // Background service only, not on a backup-only instance (kernel/base/node-mode.ts), and only while `telegram.enabled`.
  async start({ app, background }) {
    if (!background || (await import("../../../kernel/base/node-mode.ts")).backupOnly(app) || !app.config.telegram.enabled) return;
    const { startTelegram } = await import("./telegram.ts");
    dbTurn(() => startTelegram(app)).catch((e) => console.warn("[omem] Telegram 启动失败：", e.message)); await dbBegun();
  },
};

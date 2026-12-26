import { dbTurn, dbBegun } from "../../../kernel/db/turn.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const onebotModule: ModuleManifest = {
  id: "onebot",
  label: "OneBot",
  // The access token is in the variable `tokenEnv` names: kept out of sandboxed runs, the module on or off.
  config: { schema: channelsFields.onebot.unwrap(), section: "channels", fields: { "": { owner: true } }, secretEnvKeys: ["tokenEnv"] },
  // Background service only, not on a backup-only instance (kernel/base/node-mode.ts), and only while `onebot.enabled`.
  async start({ app, background }) {
    if (!background || (await import("../../../kernel/base/node-mode.ts")).backupOnly(app) || !app.config.onebot.enabled) return;
    const { startOneBot } = await import("./onebot.ts");
    dbTurn(() => startOneBot(app)).catch((e) => console.warn("[omem] OneBot 启动失败：", e.message)); await dbBegun();
  },
};

import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const telegramModule: ModuleManifest = {
  id: "telegram",
  label: "Telegram",
  config: { schema: channelsFields.telegram.unwrap(), section: "channels" },
  // 启动仍在 main.ts，后续迁入这里。
  start() {},
};

import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { channelsFields } from "../../../kernel/config/channels.ts";

export const onebotModule: ModuleManifest = {
  id: "onebot",
  label: "OneBot",
  config: { schema: channelsFields.onebot.unwrap(), section: "channels" },
  // 启动仍在 main.ts，后续迁入这里。
  start() {},
};

import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";

export const insightsModule: ModuleManifest = {
  id: "insights",
  label: "洞察",
  description: "数据页“omem 自己”的统计，和每天早上的“学到了什么”",
  adopts: { schedules: ["learning-digest"] },
  consumers,
  ...data, ...http, ...hooks,
};

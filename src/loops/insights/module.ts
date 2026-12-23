import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";
export { INSIGHT_SECTION_IDS, LEARNING_DIGEST_PART_IDS } from "./slots.ts";

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "insights.all.view": true; "insights.team.view": true }
}

export const insightsModule: ModuleManifest = {
  id: "insights",
  label: "洞察",
  description: "数据页“omem 自己”的统计，和每天早上的“学到了什么”",
  capabilities: {
    "insights.all.view": ["global", "看每个成员的用量", "看全员合计，加上每个人的运行次数、Token 和模型汇总。看不到别人具体的运行、对话和材料。", { explicitOnly: true }],
    "insights.team.view": ["global", "看团队总用量", "只看全员合计的运行次数、Token 和模型汇总，看不到每个人各用了多少。", { explicitOnly: true }],
  },
  toolGroups: [{ id: "usage", capability: "ask.send", label: "omem 运行用量（不含明细）", doc: "data", tools: ["read_usage_stats"] }],
  adopts: { schedules: ["learning-digest"] },
  consumers,
  ...data, ...http, ...hooks,
};

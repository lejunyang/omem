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
    "insights.all.view": ["global", "查看全员运行统计", "查看全员及分成员的运行次数和 token 汇总，不授予查看他人的运行、对话或材料的权限", { explicitOnly: true }],
    "insights.team.view": ["global", "查看团队总用量", "只看全员合计的运行次数、token、模型和场景汇总，不含分成员名单，也不能按角色筛选", { explicitOnly: true }],
  },
  toolGroups: [{ id: "usage", capability: "ask.send", label: "omem 运行用量（不含明细）", doc: "data", tools: ["read_usage_stats"] }],
  adopts: { schedules: ["learning-digest"] },
  consumers,
  ...data, ...http, ...hooks,
};

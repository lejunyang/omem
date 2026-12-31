import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { owned } from "./module/owned.ts";

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "metrics.edit": true }
}

export const metricsModule: ModuleManifest = {
  capabilities: {
    "metrics.edit": ["space", "改工作指标", "定义和修改空间里的业务指标，记录数值，确认或弃用助手提的指标。", { observerDefault: false, legacySpacePermission: "memory.write", denyOnMirror: true }],
  },
  id: "metrics",
  label: "指标",
  description: "业务指标的定义、取数、记录和提醒。口径由材料提供。",
  modelTasks: () => [
    { id: "metric-proposal", label: "工作指标提议", lane: "P2", onNoJudge: "hold" },
  ],
  toolGroups: [
    { id: "data", capability: "metrics.edit", label: "数据：指标、采集和报表", doc: "data", tools: ["metric_define", "metric_record", "metric_read"] },
  ],
  consumers: consumers.filter(c => c.id !== "definitions.inspect"),
  ...data, ...http, ...owned,
};

import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { owned } from "./module/owned.ts";

export const metricsModule: ModuleManifest = {
  id: "metrics",
  label: "指标",
  description: "业务指标的定义、取数、记录和提醒。口径由材料提供。",
  modelTasks: () => [
    { id: "metric-proposal", label: "工作指标提议", lane: "P2", onNoJudge: "run" },
  ],
  toolGroups: [
    { id: "data", capability: "memory.write", label: "数据：指标、采集和报表", doc: "data", tools: ["metric_define", "metric_record", "metric_read"] },
  ],
  consumers,
  ...data, ...http, ...owned,
};

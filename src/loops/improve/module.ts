import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "improve.cases.edit": true;
  }
}

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "replay-judge": true; "eval-judge": true; "eval-author": true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { replay: true; "replay-arm": true; "replay-judge": true; eval: true; "eval-arm": true; "eval-judge": true; "eval-author": true }
}

// 评测和夜间复盘的消费者跟着模块；coach、回扫回答、AI 规则草稿和助手改动的撤回留在核心（src/app/context-list.ts）。
const own = new Set(["replay-judge", "eval-judge", "replay", "replay-arm", "eval", "eval-arm", "improve.eval-collect", "improve.retrieval", "eval-author"]);

export const improveModule: ModuleManifest = {
  id: "improve",
  label: "评测与复盘",
  capabilities: {
    "improve.cases.edit": ["global", "管理个人评测题", "把自己的问答、参考答案和评分要点收入个人题库。不能运行实例评测。", { explicitOnly: true }],
  },
  description: "评测集（收题、冻结证据、几套配置并排重答）和夜间复盘（回到提问时重答、盲评，把结论用到记忆、材料级别和技能上）",
  modelTasks: () => [
    { id: "meeting-outcomes", label: "会议结果要不要记到事项上", lane: "P1", onNoJudge: "skip" },
    { id: "meeting-outcomes-replay", label: "会议结果要不要记到事项上（回放）", lane: "P3" },
    { id: "replay-arm:assistant", label: "复盘重答", lane: "P3" },
    { id: "eval-author:eval-author", label: "独立查证评测依据", lane: "P3" },
    { id: "eval-arm:assistant", label: "评测重答", lane: "P3" },
  ],
  adopts: {
    roles: ["replay-judge", "eval-judge", "eval-author"],
    runKinds: ["replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "eval-author"],
    schedules: ["replay", "eval-collect"],
  },
  roles: [
    { name: "replay-judge", file: new URL("./roles/replay-judge.md", import.meta.url), group: "improve", upkeep: true },
    { name: "eval-author", file: new URL("./roles/eval-author.md", import.meta.url), group: "improve", upkeep: true },
    { name: "eval-judge", file: new URL("./roles/eval-judge.md", import.meta.url), group: "improve", upkeep: true },
  ],
  toolGroups: [
    { id: "eval-evidence", capability: "improve.cases.edit", label: "评测集：独立查证和交草稿", doc: "agents", tools: ["find_eval_evidence", "submit_eval_evidence"], names: true },
    { id: "evals", capability: "improve.cases.edit", label: "评测集：收录原问答和评分要点", doc: "agents", tools: ["collect_eval_case"], names: true },
  ],
  consumers: consumers.filter(c => own.has(c.id)),
  ...data, ...http, ...hooks,
};

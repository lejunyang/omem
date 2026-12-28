// The studies module (docs/v2/loops/studies.md): directions, trials and findings of a study flow, its
// ledger, fix queue and trial workspaces, and the trials another of the owner's devices sends here.
// The manifest stays thin: the parts in module/ import types, constants and schemas only. The flow's
// stage drivers, ledger and `trials` object answer synchronously, so they register themselves with
// `extend("studies", …)` in hooks/flows.ts, loaded with the module's tools (src/app/module-code.ts).
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";
import { owned } from "./module/owned.ts";

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "studies.view": true;
    "studies.findings.edit": true;
    "studies.findings.decide": true;
    "studies.directions.edit": true;
  }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "peer-trial": true }
}

export const studiesModule: ModuleManifest = {
  id: "studies",
  requires: ["flows", "coding"],
  label: "研究",
  capabilities: {
    "studies.view": ["space", "查看研究", "看自己研究的方向、试验和发现，材料和仓库要能读。", { explicitOnly: true }],
    "studies.findings.edit": ["space", "维护研究发现", "按试验依据记录或修改发现。交给编码另查仓库权限。", { explicitOnly: true, denyOnMirror: true }],
    "studies.findings.decide": ["space", "判定研究发现", "确认、否决或标记已修复的发现。修改正文另需维护研究发现。", { explicitOnly: true, denyOnMirror: true }],
    "studies.directions.edit": ["space", "管理研究方向", "结束或放弃自己研究中的方向，记录结论。", { explicitOnly: true, denyOnMirror: true }],
  },
  description: "按方向逐个试验、归并发现、交给改的研究流程，和另一台设备派来的试验",
  modelTasks: roles => [
    ...roles.map(role => ({ id: `study-trial:${role}`, label: "本机研究试验", lane: "P0" as const })),
    ...roles.map(role => ({ id: `peer-trial:${role}`, label: "跨设备研究试验", lane: "P0" as const })),
  ],
  adopts: { runKinds: ["peer-trial"] },
  toolGroups: [
    { id: "study", capability: "studies.view", label: "研究：方向、试验和发现", doc: "flows", tools: ["propose_directions", "trial_report", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "study_push"], names: true },
  ],
  consumers,
  ...data, ...http, ...hooks, ...owned,
};

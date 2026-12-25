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

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "peer-trial": true }
}

export const studiesModule: ModuleManifest = {
  id: "studies",
  requires: ["flows", "coding"],
  label: "研究",
  description: "按方向逐个试验、归并发现、交给改的研究流程，和另一台设备派来的试验",
  modelTasks: roles => [
    ...roles.map(role => ({ id: `study-trial:${role}`, label: "本机研究试验", lane: "P0" as const })),
    ...roles.map(role => ({ id: `peer-trial:${role}`, label: "跨设备研究试验", lane: "P0" as const })),
  ],
  adopts: { runKinds: ["peer-trial"] },
  toolGroups: [
    { id: "study", capability: "owner", label: "研究：方向、试验和发现", doc: "flows", tools: ["propose_directions", "trial_report", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "study_push"], names: true },
  ],
  consumers,
  ...data, ...http, ...hooks, ...owned,
};

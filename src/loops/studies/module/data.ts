import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    // A trial another of the owner's devices sent here (remote-host.ts).
    "peer-trial": async ctx => (await import("../remote-host.ts")).runPeerTrial(ctx),
  },
  pull: {
    enabledOnly: true,
    after: {
      study_scopes: "item_stage_log", study_directions: "study_scopes", study_trials: "study_directions",
      study_findings: "study_trials", study_pushes: "study_findings",
    },
    tables: [
      { name: "study_scopes", key: ["item_id"], newer: "updated_at" },
      { name: "study_directions", key: ["id"], newer: "updated_at", local: ["workspace_run_id"] },
      { name: "study_trials", key: ["id"], newer: "updated_at", local: ["peer_seen"] },
      { name: "study_findings", key: ["id"], newer: "updated_at" },
      { name: "study_pushes", key: ["id"], newer: "at" },
    ],
  },
};

import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    // Assessing someone else's design (assess.ts): tech-designer reads the document and the code.
    design: async ctx => (await import("../assess.ts")).runAssessment(ctx),
  },
  pull: {
    enabledOnly: true,
    after: { designs: "voice_sessions", design_revisions: "designs" },
    // The latest version wins; versions are written once.
    tables: [
      { name: "designs", key: ["id"], newer: "updated_at" },
      { name: "design_revisions", key: ["design_id", "revision"] },
    ],
  },
};

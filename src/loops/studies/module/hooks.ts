import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/agent/jobs/periodic.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    // The brief's “上一轮的探索”: the study rounds that ended in the period (study-brief.ts).
    briefSections: [async (app, since, until) => (await import("../study-brief.ts")).studyBrief(app, since, until)],
  },
};

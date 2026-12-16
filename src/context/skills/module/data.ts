import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "skill-organize": async ctx => (await import("../jobs/organize.ts")).organizeSkills(ctx),
  },
};

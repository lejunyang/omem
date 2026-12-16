import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  runKinds: {
    "profile-review": async ctx => (await import("../profile-jobs.ts")).runProfileReview(ctx),
    "role-merge": async ctx => (await import("../profile-jobs.ts")).runRoleMerge(ctx),
  },
};

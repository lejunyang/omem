// What the design module adds to the core paths' extension points, and its key of a space's settings.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import type {} from "../../kernel/tools/module-hooks.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    finishChecks: [async (app, at) => (await import("../finish-lint.ts")).lintFinishedTask(app, at)],
    // runToolGrants answers synchronously: fix-runs.ts registers it itself (kernel/modules/extension-points.ts `extend`).
  },
};

// What the design module adds to the core paths' extension points, and its key of a space's settings.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import type {} from "../../kernel/tools/module-hooks.ts";
import { fixRunTool } from "../fix-runs.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    finishChecks: [async (app, at) => (await import("../finish-lint.ts")).lintFinishedTask(app, at)],
    runToolGrants: [fixRunTool],
  },
};

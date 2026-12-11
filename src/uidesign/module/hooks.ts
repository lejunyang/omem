// What the design module adds to the core paths' extension points, and its key of a space's settings.
// The manifest stays thin (src/app/module-list.ts): implementations are imported inside the handlers.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    // A plugin's ctx.saveProbe (plugins/figma reads a frame as a page tree) keeps it for the checks.
    pluginProbe: [async (app, call, probe) => (await import("../probe-store.ts")).savePluginProbe(app, call, probe)],
  },
};

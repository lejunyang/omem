// The extension point a plugin's `ctx.saveProbe` goes through (src/kernel/modules/plugins/catalog/blocks.ts, sandbox.ts):
// keeping a page probe a plugin built (a Figma frame read as a page tree) is the design module's.
import type { App } from "../../core/app.ts";

declare module "./extension-points.ts" {
  interface ExtensionPoints {
    /** Keep a probe a plugin handed in, in the call's space and run; throws when it is not one. With no handler, plugins get no `saveProbe`. */
    pluginProbe: (app: App, call: { runId: string | null; spaceId: string }, probe: unknown) => Promise<{ id: string; space: string }>;
  }
}

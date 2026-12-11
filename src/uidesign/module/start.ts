// What the design module starts after boot: event listeners and preview hooks.
import type { App } from "../../core/app.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";

const started = new WeakMap<App, () => void>();
export const start = {
  async start({ app }: { app: App; background: boolean }) {
    // boot and standalone startServer share this lifecycle; the first entry owns its stop function.
    if (started.has(app)) return;
    const [fix, promote, comments, mock] = await Promise.all([
      import("../fix.ts"), import("../promote.ts"), import("../comments-preview.ts"), import("../preview-mock.ts"),
    ]);
    fix.watchFixes(app);
    promote.watchPromotions(app);
    const stopComments = comments.registerPreviewCommentHooks(app);
    const stopMock = app.config.preview?.port || app.config.preview?.ports ? mock.registerPreviewMock(app) : undefined;
    const stop = () => {
      stopComments();
      stopMock?.();
      started.delete(app);
      app.events.off("close", stop);
    };
    started.set(app, stop);
    app.events.once("close", stop);
    return stop;
  },
} satisfies Partial<ModuleManifest>;

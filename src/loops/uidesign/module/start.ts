// What the design module starts after boot: event listeners and preview hooks.
import type { App } from "../../../core/app.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

const started = new WeakMap<App, () => void>();
export const start = {
  async start({ app, background }: { app: App; background: boolean }) {
    // startServer has already installed the request hooks when boot starts background work.
    if (background) {
      const [protos, probe] = await Promise.all([import("../protos/index.ts"), import("../probe/server.ts")]);
      protos.setSceneCapture(probe.sceneCaptureFor(app));
      app.events.once("close", () => protos.setSceneCapture(null));
    }
    // boot and standalone startServer share this lifecycle; the first entry owns its stop function.
    if (started.has(app)) return;
    const [fix, promote, comments] = await Promise.all([
      import("../fix.ts"), import("../protos/promote.ts"), import("../comments-preview.ts"),
    ]);
    fix.watchFixes(app);
    promote.watchPromotions(app);
    const stopComments = comments.registerPreviewCommentHooks(app);
    const stop = () => {
      stopComments();
      started.delete(app);
      app.events.off("close", stop);
    };
    started.set(app, stop);
    app.events.once("close", stop);
    return stop;
  },
} satisfies Partial<ModuleManifest>;

import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

const REVIEW = "POST /api/profiles/:name/review";

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: [REVIEW],
    rules: { [REVIEW]: "owner" },
    register(server, app) {
      server.post("/api/profiles/:name/review", async (req) => {
        const name = (req.params as { name: string }).name;
        const [{ profileExists }, { scheduleProfileReview }, { HttpError }] = await Promise.all([
          import("../proposals/store.ts"),
          import("../profile-jobs.ts"),
          import("../../../core/util.ts"),
        ]);
        if (!profileExists(app, name)) throw new HttpError(404, `没有 ${name}`);
        return scheduleProfileReview(app, name);
      });
    },
  },
};

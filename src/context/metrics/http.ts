import { dbRead } from "../../core/db.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";

// The metrics routes themselves are the metrics module's (src/context/metrics/module/routes.ts); the
// distill routes are the wiki module's (src/context/wiki/http/distill.ts). What stays registered by the
// core here is the work-files filing behind the metrics page.
export function registerMetricRoutes(server: FastifyInstance, app: App, _who: (req: FastifyRequest) => string) {
  // Work files filed once as results or process records (sources/work.ts): what it would do, do it, put it back.
  server.get("/api/work-files/records", async () => dbRead(async () => (await import("../sources/work.ts")).fileWorkRecords(app)));
  server.post("/api/work-files/records", async (req) => {
    const b = z.object({ action: z.enum(["apply", "undo"]) }).parse(req.body ?? {});
    const work = await import("../sources/work.ts");
    return b.action === "apply" ? await work.fileWorkRecords(app, { apply: true }) : await work.undoWorkRecords(app);
  });
}

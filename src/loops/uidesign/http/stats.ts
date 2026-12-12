import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { uidesignStats } from "../stats.ts";

/** The data page's numbers of the interface-design work (loops/uidesign/stats.ts), in the spaces the person may read. */
export function registerUiDesignStatsRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "写成 YYYY-MM-DD");
  server.get("/api/uidesign/stats", async (req) => {
    const r = z.strictObject({
      space: z.string().max(100).optional(),
      days: z.coerce.number().int().min(1).max(366).optional(),
      from: day.optional(),
      to: day.optional(),
    }).safeParse(req.query ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    return uidesignStats(app, who(req), r.data);
  });
}

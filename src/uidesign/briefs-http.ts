import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { HttpError } from "../core/util.ts";
// Loaded at startup: the briefs' ask handler must be there when a designer answers after a restart.
import { listBriefs, readBrief } from "./briefs.ts";

/** The design assistant's briefs for the web (docs/v2/ui-design.md §5): only the spaces the person may read. */
export function registerUiDesignRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const query = z.object({
    space: z.string().max(80).optional(),
    status: z.enum(["answered", "waiting", "decided", "overturned", "replaced"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  });
  server.get("/api/uidesign/briefs", async (req) => {
    const r = query.safeParse(req.query ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；"));
    return listBriefs(app, who(req), { spaceId: r.data.space, status: r.data.status, limit: r.data.limit });
  });
  server.get("/api/uidesign/briefs/:id", async (req) => readBrief(app, who(req), (req.params as { id: string }).id));
}

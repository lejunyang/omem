import { dbRead } from "../../../core/db.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { listEntries, readEntry, resolveEntry, revokeEntry } from "../shared/access.ts";

const id = z.object({ id: z.string().min(1) });

/**
 * Share entries (sources/shared/): read-only for whoever logs in, judged per caller in access.ts; the
 * space an entry opens is the entry's own, never one the request names. Revoking is the sharer's or a
 * target manager's.
 */
export function registerSharedEntryRoutes(server: FastifyInstance, app: App) {
  server.get("/api/source-entries", async req => {
    const b = q(z.object({ space: z.string().min(1), limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
    return { entries: await listEntries(app, who(req), b.space, b.limit) };
  });
  server.get("/api/source-entries/:id", async req => resolveEntry(app, who(req), q(id, req.params).id));
  server.get("/api/source-entries/:id/text", async req => dbRead(async () => {
    const r = q(z.object({ from: z.coerce.number().int().min(1).optional(), to: z.coerce.number().int().min(1).optional() }), req.query);
    return readEntry(app, who(req), q(id, req.params).id, r);
  }));
  server.post("/api/source-entries/:id/revoke", async req =>
    revokeEntry(app, who(req), q(id, req.params).id, q(z.object({ reason: z.string().max(500).default("") }), req.body).reason));
}

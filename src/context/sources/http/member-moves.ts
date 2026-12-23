import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../../kernel/http/request.ts";

/** Documents filed out of someone's personal space into team spaces (sources/intake/member-moves.ts): always those of the person asking. */
export function registerMemberMoveRoutes(server: FastifyInstance, app: App) {
  server.get("/api/me/team-documents", async (req) => {
    const b = q(z.object({ space: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).default(0) }), req.query);
    return (await import("../intake/member-moves.ts")).memberDocs(app, who(req), b);
  });
  server.post("/api/me/team-documents/return", async (req) => {
    const b = q(z.object({ ids: z.array(z.string()).min(1).max(100) }), req.body);
    return (await import("../intake/member-moves.ts")).returnMemberDocs(app, who(req), b.ids);
  });
  server.get("/api/me/team-documents/settings", async (req) => (await import("../intake/member-moves.ts")).memberHomingSettings(app, who(req)));
  server.put("/api/me/team-documents/settings", async (req) => {
    const b = q(z.object({ ask: z.boolean().optional(), skipDirs: z.array(z.object({ token: z.string().min(1).max(100), label: z.string().max(500) })).max(100).optional() }), req.body);
    return (await import("../intake/member-moves.ts")).setMemberHomingSettings(app, who(req), b);
  });
  server.post("/api/me/team-documents/decide", async (req) => {
    const b = q(z.object({ ids: z.array(z.string()).min(1).max(100), file: z.boolean() }), req.body);
    return (await import("../intake/member-moves.ts")).decideWaitingDocs(app, who(req), b.ids, b.file);
  });
}

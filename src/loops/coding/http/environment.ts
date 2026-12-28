import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { revokeDecision } from "../environment/approvals.ts";
import { environmentOverview } from "../environment/overview.ts";
import { environmentAction, requestSchema } from "../environment/operations.ts";

export function registerEnvironmentRoutes(server: FastifyInstance, app: App) {
  server.get("/api/coding/environment", req => environmentOverview(app, who(req)));
  server.delete("/api/coding/environment/decisions/:id", req => revokeDecision(app, who(req), (req.params as { id: string }).id));
  server.get("/api/coding/runs/:id/environment", async req =>
    environmentAction(app, who(req), (req.params as { id: string }).id, { action: "status" }));
  server.post("/api/coding/runs/:id/environment", async req =>
    environmentAction(app, who(req), (req.params as { id: string }).id, q(requestSchema, req.body)));
}

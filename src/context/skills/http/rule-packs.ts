import { disableRulePack, enableRulePack, listRulePacks } from "../rule-packs.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { operationScopeSchema } from "../../../core/config.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerRulePackRoutes(server: FastifyInstance, app: App) {
  server.get("/api/security/rule-packs", async () => ({ packs: listRulePacks(app) }));
  server.post("/api/security/rule-packs/:id/enable", async (req) => {
    const { id } = req.params as { id: string };
    const { scope, confirmation } = q(z.object({ scope: operationScopeSchema, confirmation: z.string().length(64) }).strict(), req.body);
    await enableRulePack(app, id, scope, confirmation);
    await audit(app, who(req), "operation.pack.enable", id, { scope, confirmation });
    return { ok: true };
  });
  server.post("/api/security/rule-packs/:id/disable", async (req) => {
    const { id } = req.params as { id: string };
    await disableRulePack(app, id);
    await audit(app, who(req), "operation.pack.disable", id);
    return { ok: true };
  });
}

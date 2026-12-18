import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { q, who } from "../../kernel/http/request.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { contextState } from "../../kernel/modules/context-state.ts";
import { changeContext, contextSettings } from "../context-settings.ts";

const update = z.strictObject({ id: z.string().min(1).max(40), enabled: z.boolean() });
export function registerContextRoutes(server: FastifyInstance, app: App) {
  server.get("/api/context", async () => contextSettings(app.home, contextState()));
  server.put("/api/context", async req => {
    const { id, enabled } = q(update, req.body);
    const result = changeContext(app.home, id, enabled, contextState());
    if (result.changed) audit(app, who(req), "context.update", id, { enabled });
    return result;
  });
}

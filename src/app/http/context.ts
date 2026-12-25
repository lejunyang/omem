import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { q, who } from "../../kernel/http/request.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { contextState } from "../../kernel/modules/context-state.ts";
import { changeContext, changeModule, contextSettings } from "../context-settings.ts";

const name = z.string().min(1).max(40);
/** One switch at a time: a kind by `id`, a module by `module`. */
const update = z.union([z.strictObject({ id: name, enabled: z.boolean() }), z.strictObject({ module: name, enabled: z.boolean() })]);
export function registerContextRoutes(server: FastifyInstance, app: App) {
  server.get("/api/context", async () => contextSettings(app.home, contextState()));
  server.put("/api/context", async req => {
    const body = q(update, req.body);
    if ("module" in body) {
      const result = await changeModule(app.home, body.module, body.enabled, contextState());
      if (result.changed) await audit(app, who(req), "modules.update", body.module, { enabled: body.enabled });
      return result;
    }
    const result = await changeContext(app.home, body.id, body.enabled, contextState());
    if (result.changed) await audit(app, who(req), "context.update", body.id, { enabled: body.enabled });
    return result;
  });
}

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { saveConfig, webSearchSchema } from "../core/config.ts";
import { HttpError } from "../core/util.ts";
import { providers } from "./providers/index.ts";
import { setWebKey } from "./keys.ts";
import { testWebProvider, webSettings } from "./service.ts";

export function registerWebRoutes(server: FastifyInstance, app: App) {
  server.get("/api/web/settings", async () => webSettings(app));
  server.put("/api/web/settings", async req => {
    const search = webSearchSchema.parse(req.body);
    const known = new Set(providers.map(p => p.id));
    if (search.providers.some(p => !known.has(p.id)) || Object.values(search.order).some(ids => ids.some(id => !known.has(id)))) throw new HttpError(400, "没有这个提供方");
    const next = { ...app.config, web: { search } };
    saveConfig(next, app.home); Object.assign(app.config, next);
    return webSettings(app);
  });
  server.put("/api/web/providers/:id/key", async req => {
    const id = (req.params as { id: string }).id;
    if (!providers.some(p => p.id === id)) throw new HttpError(404, "没有这个提供方");
    const body = z.object({ key: z.string().max(4096).nullable() }).strict().parse(req.body);
    setWebKey(app.home, id, body.key);
    return webSettings(app);
  });
  server.post("/api/web/providers/:id/test", async req => testWebProvider(app, (req.params as { id: string }).id));
}

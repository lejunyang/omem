import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "../../../core/app.ts";
import { changedBrowserWatch, checkedBrowserWatch, deleteBrowserWatch, listBrowserWatches, parseWatch, patchBrowserWatch, saveBrowserWatch, watchQuerySchema } from "./watches.ts";

export function registerBrowserWatchRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  server.post("/api/browser/watches", async req => saveBrowserWatch(app, who(req), req.body));
  server.get("/api/browser/watches", async req => ({ watches: await listBrowserWatches(app, who(req), parseWatch(watchQuerySchema, req.query).url) }));
  server.patch("/api/browser/watches/:id", async req => patchBrowserWatch(app, who(req), id(req), req.body));
  server.delete("/api/browser/watches/:id", async req => deleteBrowserWatch(app, who(req), id(req)));
  server.post("/api/browser/watches/:id/checked", async req => checkedBrowserWatch(app, who(req), id(req), req.body));
  server.post("/api/browser/watches/:id/changed", async req => changedBrowserWatch(app, who(req), id(req), req.body));
}

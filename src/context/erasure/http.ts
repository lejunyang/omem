import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { q, who } from "../../kernel/http/request.ts";
import { liftBlock, listBlocks } from "../../kernel/identity/capture/blocks.ts";
import { scopeSchema } from "./scope.ts";

const page = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) });
const service = () => import("./service.ts");

/** The records are gone through before the answer when that takes no more than this; a big library's goes on after it. */
const WAIT_MS = 5000;

/** Deleting on purpose (docs/v2/context/capture-privacy.md 第 4 节): always the person asking; what they may delete is judged per material (access.ts). */
export function registerErasureRoutes(server: FastifyInstance, app: App) {
  const id = (req: { params: unknown }) => (req.params as { id: string }).id;
  const settled = async (e: { id: string }, userId: string) => {
    const m = await service();
    await Promise.race([m.goOn(app).catch(() => {}), new Promise((resolve) => setTimeout(resolve, WAIT_MS).unref())]);
    return m.erasure(app, userId, e.id);
  };
  /** What the person unticked, by key. */
  const except = z.array(z.string().max(300)).max(5000).optional();
  server.post("/api/erasures/preview", async (req) => { const o = q(z.object({ scope: scopeSchema, except }), req.body); return (await service()).preview(app, who(req), o.scope, o.except); });
  server.post("/api/erasures", async (req) => settled(await (await service()).confirm(app, who(req), q(z.object({
    scope: scopeSchema, except, reason: z.string().max(500).optional(), now: z.boolean().optional(),
  }), req.body)), who(req)));
  server.get("/api/erasures", async (req) => (await service()).listErasures(app, who(req), q(page, req.query)));
  server.get("/api/erasures/:id", async (req) => (await service()).erasure(app, who(req), id(req)));
  server.post("/api/erasures/:id/undo", async (req) => (await service()).undo(app, who(req), id(req)));
  server.post("/api/erasures/:id/now", async (req) => settled(await (await service()).eraseNow(app, who(req), id(req)), who(req)));
  server.post("/api/erasures/:id/rewrite", async (req) => (await service()).rewriteNow(app, who(req), id(req)));
  server.get("/api/capture-blocks", async (req) => listBlocks(app, who(req), q(page, req.query)));
  server.delete("/api/capture-blocks/:id", async (req) => { await liftBlock(app, who(req), id(req)); return { ok: true }; });
}

import { testEmbedding } from "../../../search/embeddings.ts";
import { settingsPatch } from "../../../auth/settings-sections.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { configSchema } from "../../../core/config.ts";
import { OWNER } from "../../../core/users.ts";
import { searchProviderStatus } from "../../../search/providers.ts";
import { testReranker } from "../../../search/rerank.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerSearchProviderRoutes(server: FastifyInstance, app: App) {
  server.get("/api/search/providers", async req => {
    const status = searchProviderStatus(app);
    if (who(req) === OWNER) return status;
    const describe = ({ id, label, plugin, lastMs }: typeof status.retrievers[number]) => ({ id, label, plugin, lastMs });
    return {
      embedders: status.embedders.map(({ id, name, plugin }) => ({ id, name, plugin })),
      retrievers: status.retrievers.map(describe), rerankers: status.rerankers.map(describe),
    };
  });
  server.post("/api/search/embeddings/test", async req => {
    const cfg = q(configSchema.shape.embeddings, settingsPatch(app.config, { embeddings: req.body ?? {} }).embeddings);
    const at = Date.now();
    try { return { ok: true, dimensions: await testEmbedding(app, cfg), elapsedMs: Date.now() - at, error: null }; }
    catch (e) { return { ok: false, dimensions: null, elapsedMs: Date.now() - at, error: (e as Error).message.slice(0, 500) }; }
  });
  server.post("/api/search/rerank/test", async req => {
    const body = q(z.object({ api: z.record(z.string(), z.unknown()).nullable().optional() }).passthrough(), req.body ?? {});
    // An explicit API is the entire draft. Null clears a field before schema defaults apply.
    const api = body.api === null ? undefined : body.api === undefined ? app.config.rerank.api
      : Object.fromEntries(Object.entries(body.api).filter(([, value]) => value !== null));
    const cfg = q(configSchema.shape.rerank, { ...app.config.rerank, ...body, api });
    const at = Date.now();
    try {
      const results = await testReranker(app, cfg);
      return { ok: true, results, elapsedMs: Date.now() - at, error: null };
    } catch (e) { return { ok: false, results: [], elapsedMs: Date.now() - at, error: (e as Error).message.slice(0, 500) }; }
  });
}

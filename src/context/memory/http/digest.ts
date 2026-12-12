import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { q, ownerOnly, who } from "../../../kernel/http/request.ts";

export function registerDigestJobRoutes(server: FastifyInstance, app: App) {
  server.get("/api/digest-jobs", async (req) => {
    const o = q(z.object({ all: z.coerce.boolean().optional() }), req.query);
    const d = await import("../digest.ts");
    return d.digestsFor(app, who(req), { all: o.all }).map((j) => ({ ...j, ...d.countDigest(app, j), inflight: d.inflightCount(app, j.id), label: j.body.title ?? d.describeJob(j) }));
  });
  server.post("/api/digest-jobs", async (req) => {
    ownerOnly(req);
    return (await import("../digest.ts")).createDigestJob(app, who(req), req.body);
  });
  server.post("/api/digest-jobs/:id/:action", async (req) => {
    ownerOnly(req);
    const p = req.params as { id: string; action: string };
    const status = ({ pause: "paused", resume: "active", stop: "stopped" } as const)[p.action as "pause"];
    if (!status) throw new HttpError(404, "未知操作");
    return (await import("../digest.ts")).setDigestStatus(app, who(req), p.id, status);
  });
  // Pace of a job: batches at a time, sources and characters per batch.
  server.put("/api/digest-jobs/:id", async (req) => {
    ownerOnly(req);
    return (await import("../digest.ts")).updateDigestJob(app, who(req), (req.params as { id: string }).id, req.body);
  });
}

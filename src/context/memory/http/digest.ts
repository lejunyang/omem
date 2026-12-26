import { dbRead } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerDigestJobRoutes(server: FastifyInstance, app: App) {
  server.get("/api/digest-jobs", async (req) => dbRead(async () => {
    const o = q(z.object({ all: z.coerce.boolean().optional() }), req.query);
    const d = await import("../digest.ts");
    return seqMap(await d.digestsFor(app, who(req), { all: o.all, oversee: true }), async (j) => ({ ...j, mine: await d.digestUser(app, j) === who(req), ...await d.countDigest(app, j), inflight: await d.inflightCount(app, j.id), label: j.body.title ?? d.describeJob(j) }));
  }));
  server.get("/api/digest-jobs/options", async req => {
    const { space } = q(z.object({ space: z.string().min(1) }), req.query);
    const { mayDigest } = await import("../digest.ts");
    return { canDigest: await mayDigest(app, who(req), space, "digest"), canTriage: await mayDigest(app, who(req), space, "triage") };
  });
  server.post("/api/digest-jobs/preview", async req => {
    const d = await import("../digest.ts");
    return d.previewDigestJob(app, who(req), q(d.digestInput, req.body));
  });
  server.post("/api/digest-jobs", async (req) => {
    const d = await import("../digest.ts");
    return d.createDigestJob(app, who(req), q(d.digestInput, req.body));
  });
  server.post("/api/digest-jobs/:id/:action", async (req) => {
    const p = req.params as { id: string; action: string };
    const status = p.action === "pause" ? "paused" : p.action === "resume" ? "active" : p.action === "stop" ? "stopped" : null;
    if (!status) throw new HttpError(404, "未知操作");
    return (await import("../digest.ts")).setDigestStatus(app, who(req), p.id, status, { oversee: true });
  });
  // Pace of a job: batches at a time, sources and characters per batch.
  server.put("/api/digest-jobs/:id", async (req) => {
    return (await import("../digest.ts")).updateDigestJob(app, who(req), (req.params as { id: string }).id, req.body);
  });
}

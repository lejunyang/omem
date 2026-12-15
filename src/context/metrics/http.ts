import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";

export function registerMetricRoutes(server: FastifyInstance, app: App, _who: (req: FastifyRequest) => string) {
  // Work files filed once as results or process records (sources/work.ts): what it would do, do it, put it back.
  server.get("/api/work-files/records", async () => (await import("../sources/work.ts")).fileWorkRecords(app));
  server.post("/api/work-files/records", async (req) => {
    const b = z.object({ action: z.enum(["apply", "undo"]) }).parse(req.body ?? {});
    const work = await import("../sources/work.ts");
    return b.action === "apply" ? work.fileWorkRecords(app, { apply: true }) : work.undoWorkRecords(app);
  });

  // What the sweep and settled items nominated to keep (wiki/distill.ts): the owner's to look at, and to
  // send on (back to writing, into another space) or turn down.
  server.get("/api/distill/nominations", async (req) => {
    const q = z.object({ status: z.enum(["pending", "written", "merged", "rejected", "owner"]).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query ?? {});
    const { backfillProgress } = await import("../wiki/distill.ts");
    const rows = all(app.db, `select * from distill_nominations ${q.status ? "where status = ?" : ""} order by updated_at desc limit ?`, ...(q.status ? [q.status] : []), q.limit ?? 100);
    return { nominations: rows, backfill: backfillProgress(app) };
  });
  // What was there before nominating existed (old lookups, judged tasks, work files): what it comes to, and the owner's go.
  server.get("/api/distill/backlog", async () => (await import("../wiki/distill.ts")).backlogEstimate(app));
  server.post("/api/distill/backlog", async (req) => {
    const { BACKLOG_PARTS, startBacklog, backlogEstimate } = await import("../wiki/distill.ts");
    const b = z.object({ start: z.array(z.enum(BACKLOG_PARTS)).min(1) }).parse(req.body ?? {});
    startBacklog(app, b.start);
    return backlogEstimate(app);
  });
  server.post("/api/distill/nominations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = z.object({ status: z.enum(["pending", "rejected"]), space: z.string().min(1).optional(), note: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    const { decideNomination } = await import("../wiki/distill/nominations.ts");
    return decideNomination(app, id, b);
  });
}

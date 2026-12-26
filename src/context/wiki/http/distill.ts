// The owner's view of what was nominated to keep and of the backlog from before nominating existed
// (../distill.ts). The wiki module registers these (../module/http.ts); the paths stay as they were.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, dbRead } from "../../../core/db.ts";
import { who } from "../../../kernel/http/request.ts";

export function registerDistillRoutes(server: FastifyInstance, app: App) {
  // What the sweep and settled items nominated to keep (../distill.ts): the owner's to look at, and to
  // send on (back to writing, into another space) or turn down.
  server.get("/api/distill/nominations", async (req) => {
    const q = z.object({ status: z.enum(["pending", "written", "merged", "rejected", "owner", "insufficient"]).optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query ?? {});
    const { backfillProgress } = await import("../distill.ts");
    const rows = await all(app.db, `select * from distill_nominations ${q.status ? "where status = ?" : ""} order by updated_at desc limit ?`, ...(q.status ? [q.status] : []), q.limit ?? 100);
    return { nominations: rows, backfill: await backfillProgress(app) };
  });
  // What was there before nominating existed (old lookups, judged tasks, work files): what it comes to, and the owner's go.
  server.get("/api/distill/backlog", async () => dbRead(async () => (await import("../distill.ts")).backlogEstimate(app)));
  server.post("/api/distill/backlog", async (req) => {
    const { BACKLOG_PARTS, startBacklog, backlogEstimate } = await import("../distill.ts");
    const b = z.object({ start: z.array(z.enum(BACKLOG_PARTS)).min(1) }).parse(req.body ?? {});
    await startBacklog(app, b.start);
    return backlogEstimate(app);
  });
  // 数据页“留下了什么”的来源表：本人选某个来源不要收紧，或者改回去。
  server.put("/api/wiki/page-sources", async (req) => {
    const b = z.object({ source: z.string().min(1), keep: z.boolean() }).parse(req.body ?? {});
    const { keepPageSource } = await import("../distill/page-sources.ts");
    return keepPageSource(app, who(req), b.source, b.keep);
  });
  server.post("/api/distill/nominations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = z.object({ status: z.enum(["pending", "rejected", "merged"]), page: z.string().trim().min(1).max(200).optional(), space: z.string().min(1).optional(), note: z.string().trim().max(300).optional(), wait: z.boolean().optional() }).parse(req.body ?? {});
    const { decideNomination } = await import("../distill/nominations.ts");
    return decideNomination(app, id, b);
  });
}

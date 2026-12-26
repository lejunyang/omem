import { seqMap } from "../../../core/seq.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createRun, listRuns } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { all, one, dbRead } from "../../../core/db.ts";
import { listSchedules, nextRuns } from "../../../kernel/runs/scheduler.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { getMemory, listMemories, memoryHistory, memoryTags, remember, retract, supersede, updateMemoryText } from "../store.ts";
import { memoryQualityStats, recentRejections } from "../quality.ts";
import { ensureFolder, listFolders, moveMemories, normalizeFolder, relocateFolder, removeFolder, unfiledCount } from "../folders.ts";
import { search } from "../../search/search.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { hiddenPrivate, privateFilter } from "../../../kernel/identity/visibility/private.ts";

export function registerMemoryRoutes(server: FastifyInstance, app: App) {
  // ----------------------------------------------------------------- memories
  server.get("/api/memories", async (req) => dbRead(async () => {
    const o = q(
      z.object({ space: z.string().optional(), status: z.string().optional(), kind: z.string().optional(), q: z.string().optional(), tag: z.string().optional(), folder: z.string().optional(), unfiled: z.string().optional(), review: z.enum(["pending", "keep", "rewrite", "retract"]).optional() }),
      req.query,
    );
    const folder = o.unfiled ? null : normalizeFolder(o.folder) || undefined;
    const inFolder = (m: { folder: string }) => (folder === undefined ? true : folder === null ? !m.folder : m.folder === folder || m.folder.startsWith(folder + "/"));
    // No space named: everything this person can read (all of it for the owner).
    if (o.space) await requirePerm(app, who(req), "memories.view", o.space);
    const readable = o.space ? undefined : (await spacesWithCapability(app, who(req), "memories.view") ?? undefined);
    if (o.q) {
      const hits = await search(app, o.q, { userId: who(req), spaces: o.space ? [o.space] : readable, types: ["memory"], limit: 100, includeHistory: o.status === "all" });
      return (await seqMap(hits, (h) => getMemory(app, h.id))).filter((m) => (!o.tag || m.tags?.includes(o.tag)) && (!o.kind || m.kind === o.kind) && inFolder(m));
    }
    return listMemories(app, { viewer: who(req), spaceId: o.space, spaceIds: readable, status: o.status ?? "active", kind: o.kind, tag: o.tag, folder, review: o.review, limit: 5000 });
  }));
  // Folders: the tree on the memory page, its upkeep by hand, and an on-demand organizing pass.
  server.get("/api/memory-folders", async (req) => {
    const space = (req.query as { space?: string }).space;
    if (space) await requirePerm(app, who(req), "memories.view", space);
    const readable = await spacesWithCapability(app, who(req), "memories.view");
    const spaces = space ? [space] : (await listSpaces(app)).map((s) => s.id).filter((s) => readable === null || readable.includes(s));
    return { folders: await listFolders(app, spaces, who(req)), unfiled: Object.fromEntries((await seqMap(spaces, async (s) => [s, await unfiledCount(app, s, who(req))])).filter(([, n]) => n)) };
  });
  const folderBody = z.object({ space: z.string(), path: z.string().min(1), description: z.string().optional() });
  server.post("/api/memory-folders", async (req) => {
    const b = q(folderBody, req.body);
    const path = normalizeFolder(b.path);
    if (!path) throw new HttpError(400, "目录名不能为空");
    await ensureFolder(app, b.space, path, b.description ?? "", "user", true);
    await app.emit({ type: "changed", entity: "memory", id: path, spaceId: b.space });
    return { path };
  });
  server.patch("/api/memory-folders", async (req) => {
    const b = q(folderBody.extend({ to: z.string().optional() }), req.body);
    const path = normalizeFolder(b.path);
    if (b.description !== undefined) await ensureFolder(app, b.space, path, b.description, "user", true);
    const to = b.to === undefined ? path : normalizeFolder(b.to);
    if (to !== path) await relocateFolder(app, b.space, path, to, "user");
    await app.emit({ type: "changed", entity: "memory", id: to, spaceId: b.space });
    return { path: to };
  });
  server.delete("/api/memory-folders", async (req) => {
    const o = q(z.object({ space: z.string(), path: z.string().min(1) }), req.query);
    return { moved: await removeFolder(app, o.space, normalizeFolder(o.path), "user") };
  });
  server.post("/api/memory-folders/move", async (req) => {
    const b = q(z.object({ space: z.string(), ids: z.array(z.string()).min(1), folder: z.string() }), req.body);
    if ((await hiddenPrivate(app, who(req), "memory", b.ids)).size) throw new HttpError(404, "记忆不存在");
    return { moved: await moveMemories(app, b.space, b.ids, normalizeFolder(b.folder), "user") };
  });
  server.post("/api/memory-folders/organize", async (req) => {
    const b = q(z.object({ space: z.string() }), req.body);
    if ((await listRuns(app, { kind: "memory-organize", status: "queued" })).length || (await listRuns(app, { kind: "memory-organize", status: "running" })).length) throw new HttpError(409, "已有整理目录的运行在进行");
    return createRun(app, { kind: "memory-organize", spaceId: b.space, userId: who(req), title: "整理记忆目录" });
  });
  server.get("/api/memory-tags", async (req) => {
    const space = (req.query as { space?: string }).space;
    if (space) await requirePerm(app, who(req), "memories.view", space);
    return memoryTags(app, space, await spacesWithCapability(app, who(req), "memories.view") ?? undefined, who(req));
  });
  // Recall/effectiveness accounting for memory governance.
  server.get("/api/memory-recall-stats", async (req) => {
    const o = q(z.object({ space: z.string().optional(), includeInactive: z.coerce.boolean().optional(), sort: z.enum(["recalls", "never", "unused", "recent"]).optional() }), req.query);
    const { recallStats, memoriesWithRecall } = await import("../recall-stats.ts");
    return { stats: await recallStats(app, { spaceId: o.space, includeInactive: o.includeInactive }), memories: await memoriesWithRecall(app, { viewer: who(req), spaceId: o.space, sort: o.sort }) };
  });
  // Shortcomings seen in daily use (answers that found nothing, corrections, failures…); owner only.
  server.get("/api/shortcomings", async (req) => {
    const days = Number((req.query as { days?: string }).days ?? 7) || 7;
    const { shortcomings } = await import("../gaps.ts");
    return shortcomings(app, { since: new Date(Date.now() - days * 86400_000).toISOString(), limit: 20 });
  });
  // The nightly dream: whether it is on, when it last looked, and how many digest experiences wait to be merged.
  server.get("/api/dream/status", async () => {
    const s = (await listSchedules(app)).find((x) => x.id === "dream") ?? null;
    const last = await one<{ id: string; status: string; created_at: string; finished_at: string | null }>(app.db, "select id, status, created_at, finished_at from runs where kind = 'dream' order by created_at desc limit 1") ?? null;
    const { digestExperienceCount } = await import("../digest-merge.ts");
    return {
      enabled: !!s?.enabled,
      cron: s?.cron ?? null,
      next: s ? ((await nextRuns(app))[s.id] ?? null) : null,
      lastDreamAt: (await one<{ value: string }>(app.db, "select value from kv where key = 'dream_at'"))?.value ?? null,
      lastRun: last ? { id: last.id, status: last.status, at: last.finished_at ?? last.created_at } : null,
      digestExperiences: await digestExperienceCount(app),
    };
  });
  // Quality per backend/model, recent write-time rejections, and side-by-side comparison runs.
  server.get("/api/memory-quality", async (req) => {
    const days = Number((req.query as { days?: string }).days ?? 30) || 30;
    const ingests = await all<{ id: string; title: string; space_id: string; created_at: string; profile_id: string | null }>(
      app.db,
      "select id, title, space_id, created_at, profile_id from runs where kind = 'ingest' and id in (select parent_id from runs where kind = 'ingest-shadow') order by created_at desc limit 20",
    );
    const own = await privateFilter(app, who(req), "memories");
    const compare = await seqMap(ingests, async (r) => ({
      run: r,
      live: await all<{ id: string; kind: string; content: string; status: string; review_verdict: string | null; model: string | null; agent_profile: string | null }>(
        app.db,
        `select id, kind, content, status, review_verdict, model, agent_profile from memories where run_id = ? and ${own.sql} order by created_at`,
        r.id, ...own.params,
      ),
      shadows: await seqMap(await all<{ id: string; title: string; status: string; profile_id: string | null }>(app.db, "select id, title, status, profile_id from runs where parent_id = ? and kind = 'ingest-shadow' order by created_at", r.id), async (s) => ({
        ...s,
        writes: (await all<{ id: string; tool: string; args: string; verdict: string | null; verdict_note: string | null; model: string | null }>(app.db, "select id, tool, args, verdict, verdict_note, model from shadow_writes where run_id = ? order by at", s.id)).map((w) => ({
          ...w,
          args: JSON.parse(w.args),
        })),
        rejected: (await all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where tool <> 'write_page' and run_id = ?", s.id)).map((x) => ({ content: x.content, codes: JSON.parse(x.codes) })),
      })),
      rejected: (await all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where tool <> 'write_page' and run_id = ?", r.id)).map((x) => ({ content: x.content, codes: JSON.parse(x.codes) })),
    }));
    return {
      stats: await memoryQualityStats(app, days),
      rejections: await recentRejections(app, 40),
      pending: (await one<{ n: number }>(app.db, "select count(*) n from memories where status = 'active' and created_by = 'agent' and reviewed_at is null"))?.n ?? 0,
      review: app.config.memory.review,
      compare: app.config.memory.compare,
      runs: compare,
    };
  });
  server.get("/api/memories/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    return { memory: await getMemory(app, id), history: await memoryHistory(app, id, who(req)) };
  });
  server.post("/api/memories", async (req) => {
    const b = q(z.object({ space: z.string().default("personal"), kind: z.enum(["fact", "agreement", "preference", "experience", "person", "decision"]), subject: z.string().optional(), content: z.string().min(1), tags: z.array(z.string()).optional(), folder: z.string().optional(), asks: z.array(z.string()).optional() }), req.body);
    const folder = normalizeFolder(b.folder);
    const m = await remember(app, { spaceId: b.space, kind: b.kind, subject: b.subject, content: b.content, tags: b.tags, asks: b.asks, folder, createdBy: "user" });
    if (folder) await ensureFolder(app, b.space, folder, "", "user");
    return m;
  });
  server.post("/api/memories/:id/supersede", async (req) => {
    const b = q(z.object({ content: z.string().min(1), reason: z.string().optional(), asks: z.array(z.string()).optional() }), req.body);
    return supersede(app, (req.params as { id: string }).id, { content: b.content, reason: b.reason, asks: b.asks, createdBy: "user" });
  });
  server.put("/api/memories/:id/asks", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ asks: z.array(z.string()) }), req.body);
    const before = await getMemory(app, id);
    const { replaceMemoryAsks } = await import("../store.ts");
    const saved = await replaceMemoryAsks(app, id, b.asks);
    await audit(app, who(req), "memory.asks", saved.id, { before: (before.asks ?? []).length, after: (saved.asks ?? []).length });
    return { asks: saved.asks ?? [] };
  });
  server.patch("/api/memories/:id", async (req) => {
    const b = q(z.object({ content: z.string().optional(), subject: z.string().optional(), kind: z.enum(["fact", "agreement", "preference", "experience", "person", "decision"]).optional(), tags: z.array(z.string()).optional(), asks: z.array(z.string()).optional() }), req.body);
    return updateMemoryText(app, (req.params as { id: string }).id, b);
  });
  server.delete("/api/memories/:id", async (req) => retract(app, (req.params as { id: string }).id, ((req.query as { reason?: string }).reason ?? "本人撤回").slice(0, 200)));
}

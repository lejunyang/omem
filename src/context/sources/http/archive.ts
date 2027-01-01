import { seqFilter } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createRun } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import { getSource } from "../store.ts";
import { q, who } from "../../../kernel/http/request.ts";

export function registerArchiveRuleRoutes(server: FastifyInstance, app: App) {
  // Archive settings are owner-only, like task rules; members cannot reach these routes.
  server.get("/api/archive-rules", async () => (await import("../intake/archive.ts")).listArchiveRules(app));
  server.get("/api/archive-options", async () => {
    const { ARCHIVE_FIELDS, ARCHIVE_FIELD_HELP, ARCHIVE_KINDS, ARCHIVE_CHANNELS } = await import("../intake/archive.ts");
    return { fields: ARCHIVE_FIELDS, descriptions: ARCHIVE_FIELD_HELP, valueOptions: Object.fromEntries(Object.entries({ kind: ARCHIVE_KINDS, channel: ARCHIVE_CHANNELS }).map(([field, values]) => [field, Object.entries(values).map(([value, label]) => ({ value, label }))])), ops: ["equals", "contains", "startsWith", "endsWith", "in"] };
  });
  server.post("/api/archive-rules", async req => (await import("../intake/archive.ts")).saveArchiveRule(app, req.body));
  server.put("/api/archive-rules/order", async req => (await import("../intake/archive.ts")).orderArchiveRules(app, q(z.object({ ids: z.array(z.string()).max(500) }), req.body).ids));
  server.put("/api/archive-rules/:id", async req => (await import("../intake/archive.ts")).saveArchiveRule(app, req.body, (req.params as { id: string }).id));
  server.delete("/api/archive-rules/:id", async req => {
    await run(app.db, "delete from archive_rules where id=?", (req.params as { id: string }).id);
    return { ok: true };
  });
  server.post("/api/archive-rules/draft", async req => {
    const b = q(z.object({ space: z.string(), description: z.string().min(1).max(2000), current: z.record(z.string(), z.unknown()).optional() }), req.body);
    await getSpace(app, b.space);
    return createRun(app, { kind: "archive-rule-draft", spaceId: b.space, title: "编写归档规则", input: b, userId: who(req) });
  });
}

export function registerArchiveRoutes(server: FastifyInstance, app: App) {
  server.post("/api/archive/preview", async req => {
    const b = q(z.object({ space: z.string(), limit: z.number().int().min(1).max(200).default(100), offset: z.number().int().min(0).default(0) }), req.body);
    await requirePerm(app, who(req), "sources.view", b.space);
    return (await import("../intake/archive.ts")).previewArchive(app, b.space, b.limit, b.offset);
  });
  server.post("/api/archive/apply", async req => {
    const b = q(z.object({ space: z.string(), entries: z.array(z.object({ id: z.string(), hash: z.string(), ruleId: z.string(), ruleVersion: z.string(), target: z.string() })).max(200) }), req.body);
    for (const space of [b.space, ...b.entries.map(e => e.target)]) await requirePerm(app, who(req), "sources.edit", space);
    return (await import("../intake/archive.ts")).applyArchivePreview(app, b.space, b.entries);
  });
  server.post("/api/archive/classify", async req => {
    const b = q(z.object({ space: z.string(), ids: z.array(z.string()).min(1).max(100) }), req.body);
    await requirePerm(app, who(req), "sources.edit", b.space);
    const { sourceRoute, judgeAgain } = await import("../intake/archive.ts");
    // Explicit historical review: scope and validate the whole batch before queueing it.
    for (const id of b.ids) {
      const s = await getSource(app, id);
      if (s.spaceId !== b.space || s.deletedAt || ["code", "conversation", "activity", "work"].includes(s.kind)) throw new HttpError(400, "请选择当前空间的可归档材料");
      if (["manual", "binding"].includes((await sourceRoute(app, id))?.mode ?? "")) throw new HttpError(409, "已指定归属的材料不能由 AI 改动");
    }
    for (const id of b.ids) await judgeAgain(app, id, b.space);
    return { queued: b.ids.length };
  });
  // Material leaving the owner's personal space (sources/homing.ts) and citations readers cannot open (sources/reach.ts).
  // The settings page behind it is for whoever may change Agents, too: they see only the sources they may read.
  server.get("/api/archive/homing", async req => {
    const seen = async (id: string) => await sourceVisible(app, who(req), id) === true;
    const o = await (await import("../intake/homing.ts")).homingOverview(app);
    return { ...o, moved: await seqFilter(o.moved, m => seen(m.sourceId)), brought: await seqFilter(o.brought, b => seen(b.sourceId)), undecided: await seqFilter(o.undecided, u => seen(u.id)) };
  });
  server.post("/api/archive/homing/return", async req => {
    const b = q(z.object({ id: z.string() }), req.body);
    const { broughtHere, giveBack, lastMove, returnSource } = await import("../intake/homing.ts");
    await requirePerm(app, who(req), "sources.edit", (await getSource(app, b.id)).spaceId);
    const brought = await broughtHere(app, b.id);
    if (brought) return giveBack(app, brought, who(req));
    const last = await lastMove(app, b.id);
    if (last) await requirePerm(app, who(req), "sources.edit", last.from_space);
    return returnSource(app, b.id);
  });
  server.post("/api/archive/homing/assign", async req => {
    const b = q(z.object({ ids: z.array(z.string()).min(1).max(300), space: z.string() }), req.body);
    for (const id of b.ids) await requirePerm(app, who(req), "source.write", (await getSource(app, id)).spaceId);
    await requirePerm(app, who(req), "source.write", b.space);
    return (await import("../intake/homing.ts")).assignSources(app, b.ids, b.space);
  });
  server.post("/api/archive/homing/sweep", async req => {
    const b = q(z.object({ budget: z.number().int().min(0).max(500).optional() }), req.body ?? {});
    // In the background: a check on a large library takes minutes; progress is in GET /api/archive/homing.
    return (await import("../intake/homing.ts")).startSweep(app, b);
  });
  server.get("/api/spaces/:id/citation-reach", async req => (await import("../links/reach.ts")).citationReach(app, (req.params as { id: string }).id, who(req)));
  server.post("/api/spaces/:id/citation-reach/recheck", async req => (await import("../links/reach.ts")).queueUnreachable(app, (req.params as { id: string }).id, who(req)));
  server.get("/api/sources/:id/archive", async req => {
    const id = (req.params as { id: string }).id;
    const { spaceId } = await getSource(app, id);
    const { sourceRoute, archiveHistory } = await import("../intake/archive.ts");
    const { broughtHere } = await import("../intake/homing.ts");
    // `from`: whose it was, for someone who may give it back.
    return { route: await sourceRoute(app, id), history: await archiveHistory(app, id), from: await can(app, who(req), "sources.edit", spaceId) ? (await broughtHere(app, id))?.person ?? null : null };
  });
  server.post("/api/sources/:id/move", async req => {
    const b = q(z.object({ space: z.string(), hash: z.string(), reason: z.string().min(1).max(500), path: z.string().min(1).max(200).optional() }), req.body);
    const id = (req.params as { id: string }).id;
    // A working file is not archived by rules; the owner may still file it under another space or path.
    const source = await getSource(app, id);
    // Not a source of a closed subclass (a data definition, a case file, a chat: kernel/modules/context-classes.ts).
    requireOpenClass("sources", source, `挪动材料 src:${id}`);
    await requirePerm(app, who(req), "sources.edit", source.spaceId);
    await requirePerm(app, who(req), "sources.edit", b.space);
    if (source.kind === "work") {
      if (source.hash !== b.hash) throw new HttpError(409, "材料已更新，请重新预览");
      return (await import("../work.ts")).moveWorkFile(app, id, b.space, b.reason, "manual", b.path, { readers: [who(req)] });
    }
    return (await import("../filter/share.ts")).fileSource(app, id, b.space, b.reason, "manual", undefined, b.hash);
  });
}

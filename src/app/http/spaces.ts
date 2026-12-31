import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { cloneRepository, initRepository } from "../../kernel/base/repositories.ts";
import { scheduleSpaceSync } from "../../kernel/agent/jobs.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { createSpace, deleteSpace, findSpace, getSpace, listSpaces, spaceContent, relatedSpaces, relatedSpacesOfAll, relateSpaces, repositoryParent, setSpaceParent, unrelateSpaces, updateSpace } from "../../core/spaces.ts";
import { HttpError, slugify } from "../../core/util.ts";
import { spaceSettings } from "../../kernel/config/setting-levels.ts";
import { can, navigationScope, requirePerm } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, addMember, OWNER } from "../../core/users.ts";
import { spaceGuide, writeSpaceGuide } from "../../context/wiki/store.ts";
import { q, who } from "../../kernel/http/request.ts";
import { mergeProgress, mergeSpace } from "../space-merge/index.ts";

export function registerSpaceRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- spaces
  const spaceView = (space: Awaited<ReturnType<typeof getSpace>>, req: FastifyRequest, allowed: string[] | null) => {
    const view = space.businessParentId && allowed && !allowed.includes(space.businessParentId) ? { ...space, businessParentId: null } : space;
    return who(req) === OWNER ? view : { ...view, rootPath: undefined, settings: { larkAccess: space.settings.larkAccess, sites: space.settings.sites, sessionOthers: space.settings.sessionOthers } };
  };
  server.get("/api/spaces", async (req) => {
    const counts = new Map((await all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from sources where deleted_at is null group by space_id")).map((r) => [r.space_id, r.n]));
    const pages = new Map((await all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from pages group by space_id")).map((r) => [r.space_id, r.n]));
    const allowed = await accessibleSpaces(app, who(req));
    const navigation = await navigationScope(app, who(req));
    const shown = navigation && new Set(navigation);
    const related = await relatedSpacesOfAll(app);
    return (await listSpaces(app)).filter((s) => allowed === null || allowed.includes(s.id))
      .map((s) => ({ ...spaceView(s, req, allowed), ...(shown && !shown.has(s.id) && { hiddenInNavigation: true }), sources: counts.get(s.id) ?? 0, pages: pages.get(s.id) ?? 0, related: (related.get(s.id) ?? []).filter((r) => allowed === null || allowed.includes(r.space)) }));
  });
  // Related spaces: the owner adds or removes; removing one an agent added keeps it from coming back.
  server.post("/api/spaces/:id/related", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().min(1), note: z.string().optional() }), req.body);
    await requirePerm(app, who(req), "space.read", b.space);
    await relateSpaces(app, id, b.space, { note: b.note, origin: "owner" });
    const allowed = await accessibleSpaces(app, who(req));
    return (await relatedSpaces(app, id)).filter(r => !allowed || allowed.includes(r.space));
  });
  server.delete("/api/spaces/:id/related/:other", async (req) => {
    const { id, other } = req.params as { id: string; other: string };
    await requirePerm(app, who(req), "space.read", other);
    await unrelateSpaces(app, id, other, "owner");
    const allowed = await accessibleSpaces(app, who(req));
    return (await relatedSpaces(app, id)).filter(r => !allowed || allowed.includes(r.space));
  });
  server.post("/api/spaces", async (req) => {
    const b = q(z.object({ id: z.string().optional(), name: z.string().trim().min(1), kind: z.enum(["personal", "project", "repo", "learning", "topic"]).optional(), description: z.string().optional(), rootPath: z.string().trim().optional(), parent: z.string().optional(), init: z.boolean().optional() }), req.body);
    // A repository added under a business space (its settings' 添加仓库): managing that space is what it takes.
    if (b.parent && !await can(app, who(req), "space.manage", b.parent)) throw new HttpError(403, `不能管理空间 ${b.parent}`);
    // Both local directories and remote clones grant filesystem access on this machine: only the global
    // permission, a space role's 交办编码 does not choose directories here.
    if ((b.rootPath || b.init) && !await can(app, who(req), "code.delegate")) throw new HttpError(403, "关联仓库或本机目录要有全局的“交办编码”权限，空间角色带的不算");
    if (b.kind === "personal" && who(req) !== OWNER) throw new HttpError(403, "个人空间由 omem 建");
    // Before init or clone, so a refused parent leaves no directory behind.
    if (b.parent && (b.init || b.kind === "repo")) await repositoryParent(app, b.parent);
    if (b.init) {
      // A new empty repository: rootPath is where (absolute) or its name; by default the space's id under repos/.
      if (b.kind && b.kind !== "repo") throw new HttpError(400, "新建仓库只用于代码仓库空间");
      const id = slugify(b.id || b.name);
      if (id.startsWith("_")) throw new HttpError(400, "空间 id 不能以下划线开头（知识库保留给 Agent 档案和技能）");
      if (await findSpace(app, id)) throw new HttpError(409, `空间已存在：${id}`);
      b.rootPath = initRepository(app, b.rootPath || id);
      b.kind = "repo";
    } else if (b.kind === "repo" && b.rootPath && /^(?:[a-z][a-z\d+.-]*:\/\/|[^/\\\s]+@[^/\\\s]+:|ext::)/i.test(b.rootPath)) {
      // Validate the space before doing network work; cloneRepository validates the transport.
      const id = slugify(b.id || b.name);
      if (id.startsWith("_")) throw new HttpError(400, "空间 id 不能以下划线开头（知识库保留给 Agent 档案和技能）");
      if (await findSpace(app, id)) throw new HttpError(409, `空间已存在：${id}`);
      b.rootPath = await cloneRepository(app, b.rootPath);
      if ((await listSpaces(app)).some((s) => s.rootPath === b.rootPath)) throw new HttpError(409, "这个仓库目录已关联空间，请使用已有空间");
    }
    const s = await createSpace(app, { ...b, parentId: b.parent || null });
    // Whoever made it (other than the owner) manages it.
    if (who(req) !== OWNER) await addMember(app, s.id, who(req), "manager");
    if (s.rootPath && await can(app, who(req), "sources.edit", s.id)) await scheduleSpaceSync(app, s.id, who(req));
    return spaceView(s, req, await accessibleSpaces(app, who(req)));
  });
  // Both ends of a business link must be managed, including the old parent when detaching.
  server.post("/api/spaces/:id/parent", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ parent: z.string().nullable() }), req.body);
    if (b.parent && !await can(app, who(req), "space.manage", b.parent)) throw new HttpError(403, `不能管理空间 ${b.parent}`);
    const old = (await getSpace(app, id)).businessParentId;
    if (old) await requirePerm(app, who(req), "space.manage", old);
    return spaceView(await setSpaceParent(app, id, b.parent || null), req, await accessibleSpaces(app, who(req)));
  });
  server.get("/api/spaces/:id/repo-suggestions", async (req) => (await import("../../kernel/identity/space-repos.ts")).repoSuggestions(app, (req.params as { id: string }).id));
  server.get("/api/spaces/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    return { ...spaceView(await getSpace(app, id), req, await accessibleSpaces(app, who(req))), guide: spaceGuide(app, id), content: await spaceContent(app, id) };
  });
  server.post("/api/spaces/:id/merge", async req => {
    const body = q(z.object({ into: z.string().min(1), dir: z.string().optional(), dryRun: z.boolean().default(true) }), req.body);
    return mergeSpace(app, (req.params as { id: string }).id, body, who(req), true);
  });
  server.get("/api/spaces/:id/merge", async req => {
    const { into } = q(z.object({ into: z.string().min(1) }), req.query);
    return mergeProgress(app, (req.params as { id: string }).id, into);
  });
  // Only a space that holds nothing (core/spaces.ts deleteSpace says what is in the way).
  server.delete("/api/spaces/:id", async (req) => deleteSpace(app, (req.params as { id: string }).id));
  server.patch("/api/spaces/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ name: z.string().optional(), description: z.string().optional(), settings: z.record(z.string(), z.unknown()).optional(), guide: z.string().optional() }), req.body);
    // A mirror is set up by subscribing (core/federation.ts); a space's manager who is not the owner
    // can change document visibility and the space defaults declared in setting-levels.ts.
    if (b.settings && "mirror" in b.settings) throw new HttpError(400, "镜像空间由关注其他服务的空间时设置");
    const extra = Object.keys(b.settings ?? {}).filter((k) => k !== "larkAccess" && !Object.hasOwn(spaceSettings, k));
    if (who(req) !== OWNER && extra.length) throw new HttpError(403, `只有 omem 的主人能改这些设置：${extra.join("、")}`);
    if (b.settings) for (const [key, spec] of Object.entries(spaceSettings)) {
      if (!Object.hasOwn(b.settings, key)) continue;
      const parsed = spec.schema.safeParse(b.settings[key]);
      if (!parsed.success) throw new HttpError(400, `空间设置 ${key} 的值无效`);
      b.settings[key] = parsed.data;
    }
    if (b.guide !== undefined) writeSpaceGuide(app, id, b.guide);
    // What the last sync found is omem's to write: a page saving the settings it loaded earlier must not roll it back.
    // The same page must not undo the team's tracking settings, which have their own route and audit (/api/tracking).
    if (b.settings) for (const own of ["codeIndexState", "tracking"]) delete b.settings[own];
    return spaceView(await updateSpace(app, id, { name: b.name, description: b.description, settings: b.settings ? { ...(await getSpace(app, id)).settings, ...b.settings } : undefined }), req, await accessibleSpaces(app, who(req)));
  });
  server.post("/api/spaces/:id/sync", async (req) => scheduleSpaceSync(app, (req.params as { id: string }).id, who(req)));
}

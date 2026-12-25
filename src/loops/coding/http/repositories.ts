import { seqMap } from "../../../core/seq.ts";
import { lessonInput, listLessons, saveLesson, removeLesson } from "../code-lessons.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createBranchReview } from "../code.ts";
import { branchIndexes, dropWorktreeSpace, indexBranch, readRepositoryBranches } from "../branch/worktree-index.ts";
import { defaultBaseRef, git, isGitRepo } from "../../../core/git.ts";
import { checkoutBranch } from "../../../kernel/base/repositories.ts";
import { scheduleSpaceSync } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { all, dbBegun, dbTurn } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { scopeFor } from "../../../core/users.ts";
import { getItem } from "../../../context/items/store.ts";
import { q, who } from "../../../kernel/http/request.ts";

// ------------------------------------------------------------------- branches of a repository space
const repoFor = async (app: App, req: { params: unknown }, userId: string) => {
  const s = await getSpace(app, (req.params as { id: string }).id);
  if (!(await scopeFor(app, userId, [s.id]) ?? [s.id]).includes(s.id)) throw new HttpError(403, `不能访问空间 ${s.id}`);
  if (!s.rootPath || !isGitRepo(s.rootPath)) throw new HttpError(400, `空间 ${s.id} 没有关联 Git 仓库`);
  return s as typeof s & { rootPath: string };
};

export function registerRepositoryHistory(server: FastifyInstance, app: App) {
  server.get("/api/spaces/:id/lessons", async req => {
    const space = (req.params as { id: string }).id;
    const lessons = await listLessons(app, space);
    const ids = [...new Set(lessons.flatMap(l => l.evidence.map(e => e.run)))];
    const titles = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      for (const r of await all<{ id: string; title: string }>(app.db, `select id,title from runs where id in (${batch.map(() => "?").join(",")}) limit 100`, ...batch)) titles.set(r.id, r.title);
    }
    return lessons.map(l => ({ ...l, evidence: l.evidence.map(e => ({ ...e, title: titles.get(e.run) ?? e.run })) }));
  });
  server.get("/api/spaces/:id/branches", async (req) => {
    const s = await repoFor(app, req, who(req));
    const o = q(z.object({ fetch: z.preprocess(v => v === "false" || v === "0" ? false : v, z.coerce.boolean().optional()) }), req.query);
    const branches = await readRepositoryBranches(s.rootPath, o.fetch);
    return {
      current: git(s.rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
      base: defaultBaseRef(s.rootPath),
      branches,
      indexed: (await branchIndexes(app, s.id)).map((x) => ({ space: x.id, branch: x.settings.branch, baseRef: x.settings.baseRef, commit: x.settings.commit, updatedAt: x.updatedAt })),
    };
  });
}

export function registerRepositoryActions(server: FastifyInstance, app: App) {
  server.post("/api/spaces/:id/lessons", async req => saveLesson(app, (req.params as { id: string }).id, lessonInput.parse(req.body)));
  server.put("/api/spaces/:id/lessons/:lesson", async req => {
    const p = req.params as { id: string; lesson: string };
    const body = lessonInput.extend({ state: z.enum(["proposed", "on", "off"]) }).parse(req.body);
    return saveLesson(app, p.id, { ...body, id: p.lesson });
  });
  server.delete("/api/spaces/:id/lessons/:lesson", async req => {
    const p = req.params as { id: string; lesson: string }; await removeLesson(app, p.id, p.lesson); return { ok: true };
  });
  server.get("/api/spaces/:id/workspaces", async (req) => {
    const { listWorkspaces } = await import("../branch/workspaces.ts");
    return listWorkspaces(app, await getSpace(app, (req.params as { id: string }).id));
  });
  // Another checkout of the same repository becomes the space's directory (delegations start and apply there).
  server.post("/api/spaces/:id/relink", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ path: z.string().trim().min(1), discard: z.boolean().optional() }), req.body);
    await requirePerm(app, who(req), "sources.edit", id);
    const r = await (await import("../branch/repo-relink.ts")).relinkRepoSpace(app, id, b.path, { discard: b.discard });
    if (r.done) await scheduleSpaceSync(app, id, who(req));
    return r;
  });
  // Which branch the repository's own directory has checked out (delegations cut their work from it).
  server.put("/api/spaces/:id/branches", async (req) => {
    const s = await repoFor(app, req, who(req));
    const b = q(z.object({ current: z.string().trim().min(1).max(200) }), req.body);
    await requirePerm(app, who(req), "sources.edit", s.id);
    const r = checkoutBranch(s.rootPath, b.current);
    if (r.previous !== r.current) await scheduleSpaceSync(app, s.id, who(req));
    return r;
  });
  server.post("/api/spaces/:id/branches/index", async (req) => {
    const s = await repoFor(app, req, who(req));
    const b = q(z.object({ branch: z.string().min(1), base: z.string().optional(), fetch: z.boolean().optional() }), req.body);
    return indexBranch(app, s.id, b.branch, { base: b.base, fetch: b.fetch });
  });
  server.delete("/api/spaces/:id/branches/index", async (req) => {
    const s = await repoFor(app, req, who(req));
    const o = q(z.object({ branch: z.string().min(1) }), req.query);
    const index = (await branchIndexes(app, s.id)).find((x) => x.settings.branch === o.branch);
    void dbTurn(() => dropWorktreeSpace(app, index?.id ?? "")); await dbBegun();
    return { ok: true };
  });
  server.post("/api/review-branch", async (req) => {
    const ai = z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() });
    const b = q(z.object({ space: z.string().optional(), repos: z.array(z.string()).min(1), branch: z.string().min(1), branches: z.record(z.string(), z.string()).optional(), base: z.string().optional(), task: z.string().optional(), title: z.string().optional(), fetch: z.boolean().optional(), othersWork: z.boolean().optional(), readSpaces: z.array(z.string()).optional(), itemId: z.string().optional(), reviewAis: z.record(z.string(), ai).optional() }), req.body);
    const userId = who(req);
    const wanted = [...b.repos, ...(b.space ? [b.space] : []), ...(b.readSpaces ?? [])];
    const allowed = await scopeFor(app, userId, wanted) ?? wanted;
    for (const id of wanted) if (!allowed.includes(id)) throw new HttpError(403, `不能访问空间 ${id}`);
    for (const id of b.repos) await requirePerm(app, userId, "code.delegate", id);
    if (b.itemId && (await getItem(app, b.itemId)).userId !== userId) throw new HttpError(403, "不能使用他人的事项");
    const { validateExecution } = await import("../../../kernel/agent/execution.ts");
    const reviewExecutions = b.reviewAis ? Object.fromEntries(await seqMap(Object.entries(b.reviewAis), async ([k, v]) => [k, (await validateExecution(app, { ...v, source: "user", reason: "本人发起分支评审时指定" }, userId))!])) : undefined;
    return createBranchReview(app, { ...b, reviewExecutions }, null, userId);
  });
}

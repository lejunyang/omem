import { seqFilter, seqMap } from "../../../core/seq.ts";
import { hostname } from "node:os";
import { bearerToken as bearer } from "../../../kernel/identity/http.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { listAgentSpecs, readAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { applyCodeRun, codeApplyTargets, codeFolders, codeRunsAt, codeRepos, discardCodeRun } from "../code.ts";
import { actCodeGit, codeGitActionSchema, readCodeGit } from "../branch/code-git.ts";
import { requireOwnPush } from "../branch/delegation-remote.ts";
import { resolveRunProfile } from "../../../kernel/agent/run/runner.ts";
import type { RoleName } from "../../../core/config.ts";
import { cancelRun, getRun, reviewRounds } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { all, one, dbTurn, dbRead } from "../../../core/db.ts";
import { saveConfig } from "../../../core/config.ts";
import { businessOf, findSpace, getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { requestReviewAudience } from "../../../kernel/identity/routes.ts";
import { audit, can, canAccessRun, canDelegateRun, requirePerm } from "../../../kernel/identity/permissions.ts";
import { accessibleSpaces, canWrite, OWNER, scopeFor } from "../../../core/users.ts";
import { requireItem } from "../../../context/items/access.ts";
import { getItem } from "../../../context/items/store.ts";
import { queueCodeWork } from "../code-delegate.ts";
import { workItem } from "../../../context/items/work/materials.ts";
import { readRunFile, type RunFile } from "../../../kernel/agent/run/run-file.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";

// 旧接口的运行归属检查，历史读取和修改都沿用。
const ownRun = async (app: App, req: FastifyRequest, id: string) => {
  const owner = (await one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id))?.user_id;
  if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
};

// 推送、应用、丢弃和它们用到的本机目录：由发起人自己来，空间角色带的交办编码动不了别人的；全局那一份照旧可以。
const ownOrGlobal = async (app: App, req: FastifyRequest, id: string) => {
  if (!await can(app, who(req), "code.delegate")) await ownRun(app, req, id);
};

/** Whose reading of a code tour it is, and which of its repositories they may see. */
const tourReader = async (app: App, req: FastifyRequest) => {
  const id = (req.params as { id: string }).id, userId = who(req);
  const { workRootOf } = await import("../tasks/code-tasks.ts");
  if (!await canAccessRun(app, userId, await workRootOf(app, id), "code.review.view")) throw new HttpError(404, "交办不存在");
  return [app, id, { userId, spaces: await spacesWithCapability(app, userId, "code.review.view") }] as const;
};
const tour = () => import("../tour/tour.ts");

// 关掉编码仍能读已有记录，也能经通用运行接口停止旧队列。
export function registerDelegationHistory(server: FastifyInstance, app: App) {
  server.post("/api/runs/:id/cancel", async (req) => {
    const id = (req.params as { id: string }).id;
    // Stopping a coding round from the page is the owner's stop: no automatic round after it.
    const r = await getRun(app, id);
    if (r.kind === "code" && ["queued", "running"].includes(r.status)) {
      const { stopCodeWork } = await import("../code-steer.ts");
      await stopCodeWork(app, id, "本人在网页上停下");
      return getRun(app, id);
    }
    return cancelRun(app, id);
  });
  server.post("/api/runs/:id/retry", async (req) => {
    const id = (req.params as { id: string }).id;
    return (await import("../../../kernel/agent/run/retry.ts")).retryRun(app, id);
  });
  // CI of what the delegation pushed (agents/code-ci.ts): its watches, and look again / stop / fix once more.
  server.get("/api/runs/:id/ci", async (req) => {
    const m = await import("../checks/code-ci.ts");
    const user = who(req);
    return { watches: await m.ciWatchesFor(app, user, { runId: (req.params as { id: string }).id }, await scopeFor(app, user, null)) };
  });
  // ---- delegations driven by tasks (docs/v2/loops/coding/coding-loop.md; agents/code-tasks.ts, code-loop.ts)
  server.get("/api/runs/:id/tasks", async (req) => {
    const id = (req.params as { id: string }).id;
    const t = await import("../tasks/code-tasks.ts");
    if (!await t.isTaskWork(app, id)) return { taskMode: false };
    const rootId = await t.workRootOf(app, id);
    if (!await canAccessRun(app, who(req), rootId, "code.work.view")) throw new HttpError(404, "交办不存在");
    const last = await t.lastRound(app, rootId);
    const w = await t.workState(app, rootId);
    return {
      taskMode: true, rootId, tasks: await t.listTasks(app, rootId), checkpoints: await t.listCheckpoints(app, rootId), artifacts: await (await import("../../../kernel/agent/run/artifacts.ts")).artifactCounts(app, rootId),
      work: { budget: w.budget, budgetBy: w.budgetBy ?? null, until: w.until, round: Number(last.input.round ?? 1), lastRunId: last.id, paused: w.paused ?? null, viewed: w.viewed?.[who(req)] ?? 0, status: last.status, verdict: last.output.verdict ?? null, stage: last.output.reviewStage ?? null, reverts: (w.reverts ?? []).flatMap((r) => (r.seq !== undefined ? [r.seq] : [])), pending: (w.reverts ?? []).map(t.revertLabel), max: app.config.agents.autoAdvance.codeRoundsMax, look: w.look ? { checks: w.look.checks.map((c) => c.name), ai: Object.fromEntries(w.look.checks.map((c) => [c.name, w.lookAI?.[c.name] ?? null])) } : null },
    };
  });
  // A file at a commit of the work's repositories (VS Code's two sides of a task's change).
  server.get("/api/runs/:id/file-at", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const o = q(z.object({ space: z.string().min(1), path: z.string().min(1).max(1000), rev: z.string().min(7).max(64) }), req.query);
    const t = await import("../tasks/code-tasks.ts");
    const { worktreesOf } = await import("../code.ts");
    const bytes = await t.fileAt(app, await worktreesOf(app, await t.workRootOf(app, id)), o.space, o.path, o.rev);
    if (!bytes) return { missing: true, text: "" };
    if (bytes.subarray(0, 8000).includes(0)) return { binary: true, text: "" };
    return { text: bytes.toString("utf8") };
  });
  // One task's change, a stretch between checkpoints, everything since the viewer last looked, or the branch against another.
  server.get("/api/runs/:id/task-diff", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    const o = q(z.object({ tasks: z.string().regex(/^[\dTt, ]+$/).optional(), from: z.coerce.number().int().min(0).optional(), to: z.coerce.number().int().min(0).optional(), since: z.enum(["viewed"]).optional(), base: z.string().max(200).regex(/^(?!-)[\w./-]+$/, "分支名不对").optional(), work: z.enum(["1"]).optional() }), req.query);
    const t = await import("../tasks/code-tasks.ts");
    // Tasks and checkpoints only exist on a task-driven work; the whole change (`work`) and the branch
    // against another (`base`) are there for every delegation and branch review, also one an outside
    // Agent codes and has not handed in yet.
    const byTask = o.tasks !== undefined || o.from !== undefined || o.to !== undefined || o.since !== undefined;
    const taskWork = await t.isTaskWork(app, id);
    if (!taskWork && byTask) throw new HttpError(400, "这次交办不是按修改项推进的：只能看全部改动（work=1）或和某个分支比较（base=）");
    const rootId = await t.workRootOf(app, id);
    if (!await canAccessRun(app, who(req), rootId, "code.review.view")) throw new HttpError(404, "交办不存在");
    const tasks = o.tasks ? o.tasks.split(/[,\s]+/).filter(Boolean).map((x) => t.parseTaskRef(x)) : undefined;
    const { worktreesOf } = await import("../code.ts");
    const work = !o.base && (!!o.work || (!taskWork && !byTask));
    const allowed = await spacesWithCapability(app,who(req),"code.review.view");
    const trees = (await worktreesOf(app,rootId)).filter(w => !allowed || allowed.includes(w.space));
    return { patches: await t.workPatches(app,rootId,trees,{tasks,from:o.from,to:o.to,since:o.since,base:o.base,work,userId:who(req)}) };
  }));
  // Every round of the delegation a coding run belongs to, with each check's findings.
  server.get("/api/runs/:id/reviews", async (req) => {
    const r = await getRun(app, (req.params as { id: string }).id);
    if (r.kind !== "code") throw new HttpError(400, "只有编码交办有评审");
    const { checkLabel, lookName, reviewChecks, reviewsOf } = await import("../review/review.ts");
    const { sessionChecks } = await import("../review/sessions.ts");
    const chain = (r.output as { codeChain?: { rounds: string[] } }).codeChain;
    const { rounds, children } = await reviewRounds(app, chain?.rounds ?? [r.id], await requestReviewAudience(app, req, who(req)));
    const checks = reviewChecks(app);
    const infos = new Map(checks.map((c) => [c.name, c]));
    // A second look by another model is the check under its look name (code-overlap.ts).
    const labels = Object.fromEntries(checks.flatMap((c) => [[c.name, c.label], [lookName(c.name), checkLabel(infos, lookName(c.name))]]));
    const { getAsk } = await import("../../../kernel/asks/asks.ts");
    // The owner's open decision on a round (plan to confirm, stopped review), answered from the run page.
    const askOf = async (id: unknown) => { try { const a = typeof id === "string" ? await getAsk(app, id) : null; return a ? { id: a.id, status: a.status, question: a.question, options: a.options, answer: a.answer, handler: (await one<{ h: string | null }>(app.db, "select json_extract(context, '$.handler') h from asks where id = ?", a.id))?.h ?? null } : null; } catch { return null; } };
    // A stage review under way: per check, when it started and the AI it runs on (the host's status lines
    // tagged with the check; mid-round verifications carry `verify` and are left out). Only for running rounds.
    const liveChecks = async (roundId: string, reviewRuns: { id: string }[]) => {
      const out: Record<string, { startedAt?: string; ai?: string }> = {};
      const ids = [roundId, ...reviewRuns.map((c) => c.id)];
      for (const e of await all<{ c: string; t: string; at: string }>(app.db, `select json_extract(data, '$.check') c, json_extract(data, '$.text') t, at from run_events
          where run_id in (select value from json_each(?)) and type = 'status' and json_extract(data, '$.phase') = 'reviewer' and json_extract(data, '$.verify') is null order by at`, JSON.stringify(ids))) {
        // The backend’s name may hold half-width brackets (“Codex (CLI)”); the reason follows in full-width ones.
        const m = /^使用 AI：([^（]+)/.exec(e.t ?? "");
        // A session of several checks speaks for each of them.
        for (const name of e.c ? sessionChecks(e.c) : []) {
          const o = (out[name] ??= {});
          o.startedAt ??= e.at;
          if (m) o.ai = m[1].trim();
        }
      }
      return out;
    };
    // A review that waited for the owner (a confirmed plan, a retry, a later split) ran in runs of its own.
    return {
      rounds: await seqMap(rounds, async (x) => ({
        runId: x.id, round: (x.input as { round?: number }).round ?? 1, status: x.status,
        plan: x.output.reviewPlan ?? null, verdict: x.output.verdict ?? null, stage: x.output.reviewStage ?? null,
        lead: x.output.reviewLead ?? null, stop: x.output.reviewStop ?? null, changePoints: (x.output.changePoints as { points?: unknown[] } | undefined)?.points ?? null, ask: await askOf(x.output.reviewAskId), acceptedByOwner: !!x.output.acceptedByOwner,
        reviewRuns: children.get(x.id) ?? [],
        ...(["plan", "checks", "lead"].includes(String(x.output.reviewStage ?? "")) ? { live: await liveChecks(x.id, children.get(x.id) ?? []) } : {}),
      })),
      reviews: await reviewsOf(app, rounds.map((x) => x.id)),
      labels,
    };
  });
  // The code tour (tour/tour.ts): the last one written, with the change it explains.
  server.get("/api/runs/:id/tour", async (req) => dbRead(async () => (await tour()).readTour(...await tourReader(app, req))));
  // What this reader marked, asked and noted in it: their own, for the page and the editor alike.
  server.get("/api/runs/:id/tour/notes", async (req) => dbRead(async () => (await tour()).readNotes(...await tourReader(app, req))));
  // Later work on the branch a review's findings were handed to (review-fix.ts fixed_by), and the newest
  // work on the branch after this one: an older review shows its findings' latest state and points
  // questions and fixes at that code.
  server.get("/api/runs/:id/latest-state", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const { fixedByInfo, newerWork, workRuns } = await import("../review/review-fix.ts");
    const runs = await workRuns(app, id);
    const marks = runs.map(() => "?").join(",");
    const by = (await all<{ b: string }>(app.db, `select distinct f.fixed_by b from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${marks}) and f.fixed_by is not null`, ...runs)).map((x) => x.b);
    return { fixedBy: await fixedByInfo(app, by), newer: await newerWork(app, id, who(req)) };
  });
  // A round without a requirement split of its own borrows the latest one on its work or branch (review-fix.ts inheritedSplit).
  server.get("/api/runs/:id/inherited-split", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    return { split: await (await import("../review/review-fix.ts")).inheritedSplit(app, id, who(req)) };
  });
  // Other unfinished delegations and branch reviews on the same branch, whose findings can be fixed together.
  server.get("/api/runs/:id/same-branch", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    return (await import("../review/review-fix.ts")).sameBranchWork(app, id, who(req));
  });
  // What a re-review found of the earlier reviews' findings (agents/rereview.ts).
  server.get("/api/runs/:id/prior", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const { earlierReviews, judgedIn } = await import("../review/rereview.ts");
    return { of: (await earlierReviews(app, id))[0] ?? null, findings: await judgedIn(app, id) };
  });
  server.get("/api/runs/:id/review-sync", async req => {
    const { id } = req.params as { id: string };
    await ownRun(app, req, id);
    return (await import("../review/review-sync.ts")).reviewSyncView(app, id, who(req));
  });

  async function runFile(req: FastifyRequest): Promise<RunFile> {
    const o = q(z.object({ space: z.string().optional(), path: z.string().min(1).max(1000) }), req.query);
    return readRunFile(app, (req.params as { id: string }).id, o, who(req));
  }
  const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml" };
  const imageType = (path: string) => IMAGE_TYPES[path.split(".").pop()!.toLowerCase()];
  server.get("/api/runs/:id/file", async (req) => dbRead(async () => {
    const f = await runFile(req);
    const meta = { from: f.from, space: f.space, path: f.path, size: f.size, ...(f.sourceId ? { sourceId: f.sourceId } : {}) };
    // Images are shown, other binaries offered as a download (…/file/raw); text comes as lines.
    if (imageType(f.path)) return { ...meta, binary: "image" };
    if (f.size > 2 * 1024 * 1024) return { ...meta, binary: "large" };
    const bytes = f.bytes();
    if (bytes.subarray(0, 8000).includes(0)) return { ...meta, binary: "other" };
    return { ...meta, lines: bytes.toString("utf8").split(/\r?\n/) };
  }));
  server.get("/api/runs/:id/file/raw", async (req, reply) => dbTurn(async () => {
    const f = await runFile(req);
    const type = imageType(f.path);
    const name = f.path.split("/").pop()!.replace(/["\\r\n]/g, "_");
    // Shown in an <img> or saved; never run as a page of this site (an SVG can carry script).
    reply.header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("content-disposition", `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.type(type ?? "application/octet-stream").send(f.bytes());
  }));
  // One side of a binary in a run's diff, by the blob id the diff names (a deleted image, the old
  // version of a changed one): read from the repository the run works in, nothing else.
  server.get("/api/runs/:id/blob", async (req, reply) => {
    const o = q(z.object({ space: z.string().min(1), oid: z.string().regex(/^[0-9a-f]{7,64}$/), path: z.string().min(1).max(1000) }), req.query);
    const r = await getRun(app, (req.params as { id: string }).id);
    if (r.kind !== "code") throw new HttpError(400, "只有编码交办有文件");
    const allowed = await accessibleSpaces(app, who(req));
    if (allowed && !allowed.includes(o.space)) throw new HttpError(404, `找不到文件 ${o.path}`);
    const { worktreesOf } = await import("../code.ts");
    const root = String(r.input.continueFrom ?? r.id);
    const wt = (await worktreesOf(app, root)).find((w) => w.space === o.space);
    if (!wt && !(((await getRun(app, root)).input as { repos?: string[] }).repos ?? []).includes(o.space)) throw new HttpError(404, `这次交办没有改 ${o.space}`);
    const dir = wt && existsSync(wt.path) ? wt.path : (await findSpace(app, o.space))?.rootPath;
    if (!dir) throw new HttpError(404, `找不到 ${o.space} 的仓库`);
    const kind = spawnSync("git", ["cat-file", "-t", o.oid], { cwd: dir, encoding: "utf8", windowsHide: true });
    if (kind.status !== 0 || kind.stdout.trim() !== "blob") throw new HttpError(404, `仓库里没有这个版本的 ${o.path}`);
    const shown = spawnSync("git", ["cat-file", "blob", o.oid], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (shown.status !== 0) throw new HttpError(404, `读不到这个版本的 ${o.path}`);
    const type = imageType(o.path);
    const name = o.path.split("/").pop()!.replace(/["\\\r\n]/g, "_");
    reply.header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    reply.header("content-disposition", `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.type(type ?? "application/octet-stream").send(shown.stdout);
  });
}

export function registerDelegationActions(server: FastifyInstance, app: App) {
  // Folders to open in an editor; `local`: the page is on this machine (loopback, no token), so a
  // local link works; otherwise the viewer reaches them over SSH (`host` keys their alias for it).
  server.get("/api/runs/:id/folders", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownOrGlobal(app, req, id);
    const local = !bearer(req) && /^(127\.|::1$|::ffff:127\.)/.test(req.ip ?? "");
    return { local, host: hostname(), platform: process.platform, folders: await codeFolders(app, id) };
  });
  // The delegations an editor opened on `folder` belongs to (the VS Code extension, docs/v2/adapters/ide.md).
  server.get("/api/code-runs/at", async (req) => {
    const { folder } = q(z.object({ folder: z.string().min(1) }), req.query);
    const runs = await codeRunsAt(app, folder, who(req) === OWNER ? null : who(req));
    return { runs: await seqFilter(runs, (r) => canDelegateRun(app, who(req), r.id)) };
  });
  // A read-only link to a review's conclusion for someone outside omem (core/shares.ts shareReview).
  server.post("/api/runs/:id/share-review", async (req) => {
    const id = (req.params as { id: string }).id;
    const { shareReview } = await import("../../../kernel/identity/shares.ts");
    const s = await shareReview(app, id, who(req));
    await audit(app, who(req), "share.review", id, { share: s.id });
    return s;
  });
  // A round waiting for an outside Agent to code, done by this machine's Agents instead (review-fix.ts codeHere).
  server.post("/api/runs/:id/code-here", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    return (await import("../review/review-fix.ts")).codeHere(app, id, who(req));
  });
  server.get("/api/runs/:id/apply-targets", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownOrGlobal(app, req, id);
    return codeApplyTargets(app, id);
  });
  server.post("/api/runs/:id/apply", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownOrGlobal(app, req, id);
    await requireOwnPush(app, who(req), id);
    // `spaces`: push only these repositories of a delegation on work branches; the others are left as they are.
    const b = q(z.object({ squash: z.string().trim().max(10000).optional(), force: z.boolean().optional(), spaces: z.array(z.string().min(1)).max(50).optional() }), req.body ?? {});
    return applyCodeRun(app, id, { squash: b.squash || undefined, force: b.force, spaces: b.spaces });
  });
  // A delegation's work branch (src/loops/coding/branch/code-branch.ts): its state, and what the owner does with it before confirming.
  server.get("/api/runs/:id/branch", async (req) => {
    const id = (req.params as { id: string }).id;
    const owner = (await one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id))?.user_id;
    if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
    // `mine`: the viewer is the one whose Git login it is pushed with, who alone confirms it.
    return (await (await import("../branch/code-branch.ts")).branchStatus(app, id)).map((b) => ({ ...b, login: b.login && { ...b.login, mine: who(req) === owner } }));
  });
  server.post("/api/runs/:id/branch", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().min(1), action: z.enum(["rename", "checkout", "squash"]), name: z.string().trim().max(200).optional(), message: z.string().trim().max(10000).optional() }), req.body);
    await requireHostAccount(app, who(req));
    const m = await import("../branch/code-branch.ts");
    if (b.action === "rename") return m.renameWorkBranch(app, id, b.space, b.name ?? "");
    if (b.action === "checkout") return m.checkoutInMain(app, id, b.space);
    return m.squashWorkBranch(app, id, b.space, b.message ?? "");
  });
  // Merge or rebase the work branch onto another branch: a round of Git work, conflicts to the coding Agent.
  server.post("/api/runs/:id/sync", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ onto: z.string().trim().min(1).max(200), mode: z.enum(["merge", "rebase"]).optional() }), req.body);
    await requireHostAccount(app, who(req));
    return (await import("../code.ts")).queueSyncRound(app, id, { onto: b.onto, mode: b.mode ?? "merge" }, who(req));
  });
  server.get("/api/runs/:id/git", async (req) => {
    await ownOrGlobal(app, req, (req.params as { id: string }).id);
    const { space } = q(z.object({ space: z.string().min(1) }), req.query);
    if (!(await scopeFor(app, who(req), [space]) ?? [space]).includes(space)) throw new HttpError(403, "不能访问该仓库");
    return readCodeGit(app, (req.params as { id: string }).id, space);
  });
  server.post("/api/runs/:id/git", async (req) => {
    await ownOrGlobal(app, req, (req.params as { id: string }).id);
    const body = q(codeGitActionSchema, req.body);
    if (!(await scopeFor(app, who(req), [body.space]) ?? [body.space]).includes(body.space)) throw new HttpError(403, "不能访问该仓库");
    if (body.action !== "commit") await requireOwnPush(app, who(req), (req.params as { id: string }).id);
    return actCodeGit(app, (req.params as { id: string }).id, body, who(req));
  });
  // The target branch moved since the work began: redo the work on its latest commit (code-sync.ts).
  server.post("/api/runs/:id/move-to-target", async (req) => {
    const body = q(z.object({ mode: z.enum(["merge", "rebase"]).default("merge") }), req.body ?? {});
    const id = (req.params as { id: string }).id;
    const owner = (await one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id))?.user_id;
    if (who(req) !== OWNER && owner !== who(req)) throw new HttpError(404, "运行不存在");
    return (await import("../code.ts")).queueMoveToTarget(app, id, who(req), body.mode);
  });
  server.post("/api/runs/:id/ci", async (req) => {
    const b = q(z.object({ action: z.enum(["recheck", "stop", "fix"]), watch: z.string().optional() }), req.body);
    const m = await import("../checks/code-ci.ts");
    const user = who(req);
    return m.ciAction(app, user, { runId: (req.params as { id: string }).id }, b.action, await scopeFor(app, user, null), b.watch);
  });
  server.post("/api/runs/:id/discard", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownOrGlobal(app, req, id);
    await discardCodeRun(app, id);
    return { ok: true };
  });
  // The owner adds a task: it is coded in the next round (now, when nothing is running).
  server.post("/api/runs/:id/tasks", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ title: z.string().trim().min(1).max(200), detail: z.string().max(8000).optional() }), req.body);
    const t = await import("../tasks/code-tasks.ts");
    if (!await t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = await t.workRootOf(app, id);
    const task = await t.addTask(app, rootId, { title: b.title, doneWhen: b.detail?.trim() ?? "", kind: "owner", origin: { note: b.detail?.trim() || b.title } }, who(req));
    const next = await (await import("../code-loop.ts")).advanceWork(app, rootId, { owner: true });
    return { task, next: next?.id ?? null };
  });
  // Another stage review of a task-driven delegation, from a checkpoint (code-loop.ts reviewAgain).
  server.post("/api/runs/:id/review-again", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ from: z.number().int().min(0).optional() }), req.body ?? {});
    const t = await import("../tasks/code-tasks.ts");
    if (!await t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const next = await (await import("../code-loop.ts")).reviewAgain(app, await t.workRootOf(app, id), { from: b.from });
    return { next: next.id };
  });
  server.post("/api/runs/:id/tasks/:seq", async (req) => {
    const { id, seq: raw } = req.params as { id: string; seq: string };
    await ownRun(app, req, id);
    const b = q(z.object({ action: z.enum(["answer", "skip", "reopen", "wontdo", "revert"]), choice: z.string().max(200).nullable().optional(), text: z.string().max(8000).optional(), redo: z.boolean().optional() }), req.body);
    const t = await import("../tasks/code-tasks.ts");
    const loop = await import("../code-loop.ts");
    if (!await t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = await t.workRootOf(app, id);
    const seq = t.parseTaskRef(raw);
    const task = await t.getTask(app, rootId, seq);
    const by = who(req);
    let next: { id: string } | null = null;
    if (b.action === "answer" || b.action === "skip") next = await loop.answerTask(app, rootId, seq, { choice: b.choice ?? null, text: b.text ?? null, skip: b.action === "skip" }, by);
    else if (b.action === "wontdo") {
      if (!b.text?.trim()) throw new HttpError(400, "不做要写一句理由");
      if (["done", "wontdo", "reverted"].includes(task.state)) throw new HttpError(409, `${t.taskLabel(seq)} 已经是「${t.TASK_STATE_LABEL[task.state]}」`);
      await t.updateTask(app, rootId, seq, { state: "wontdo", answer: b.text.trim() }, { by, kind: "owner", text: `本人决定不做：${b.text.trim()}` });
      await loop.closeTaskAsk(app, rootId, seq);
      next = await loop.advanceWork(app, rootId, { owner: true });
    } else if (b.action === "reopen") {
      if (!["done", "wontdo", "reverted"].includes(task.state)) throw new HttpError(409, `${t.taskLabel(seq)} 还没结束，不用重开`);
      await t.updateTask(app, rootId, seq, { state: "todo", attempts: 0 }, { by, kind: "owner", text: `本人要求重做${b.text?.trim() ? `：${b.text.trim()}` : ""}` });
      next = await loop.advanceWork(app, rootId, { owner: true });
    } else {
      await t.scheduleRevert(app, rootId, seq, b.text?.trim() || "本人要求回退", by, { redo: b.redo ?? false });
      next = await loop.advanceWork(app, rootId, { owner: true });
    }
    return { task: await t.getTask(app, rootId, seq), next: next?.id ?? null };
  });
  // Take back a stretch (to a checkpoint), a file (as it was at a revision) or one hunk; the next round does it first.
  server.post("/api/runs/:id/revert", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({
      checkpoint: z.number().int().min(0).optional(),
      file: z.object({ space: z.string().min(1), path: z.string().min(1).max(1000), rev: z.string().min(7).max(64) }).optional(),
      patch: z.object({ space: z.string().min(1), text: z.string().min(1).max(200_000) }).optional(),
      reason: z.string().max(4000).optional(),
    }), req.body);
    const t = await import("../tasks/code-tasks.ts");
    if (!await t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = await t.workRootOf(app, id);
    const { worktreesOf } = await import("../code.ts");
    const op = b.checkpoint !== undefined ? { checkpoint: b.checkpoint } : b.file ? { file: b.file } : b.patch ? { patch: b.patch } : null;
    if (!op) throw new HttpError(400, "要回退什么：检查点、文件或一段改动");
    await t.scheduleWorkRevert(app, rootId, await worktreesOf(app, rootId), { ...op, reason: b.reason } as never, who(req));
    const next = await (await import("../code-loop.ts")).advanceWork(app, rootId, { owner: true });
    return { reverts: ((await t.workState(app, rootId)).reverts ?? []).map(t.revertLabel), next: next?.id ?? null };
  });
  server.post("/api/runs/:id/work", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ paused: z.boolean().optional(), viewed: z.number().int().min(0).optional() }), req.body);
    const t = await import("../tasks/code-tasks.ts");
    if (!await t.isTaskWork(app, id)) throw new HttpError(400, "这次交办不是按修改项推进的");
    const rootId = await t.workRootOf(app, id);
    let next: { id: string } | null = null;
    if (b.viewed !== undefined) await t.setWorkState(app, rootId, { viewed: { ...((await t.workState(app, rootId)).viewed ?? {}), [who(req)]: b.viewed } });
    if (b.paused === true) await t.setWorkState(app, rootId, { paused: "owner" });
    if (b.paused === false) {
      await t.setWorkState(app, rootId, { paused: null });
      next = await (await import("../code-loop.ts")).advanceWork(app, rootId, { owner: true });
    }
    return { work: await t.workState(app, rootId), next: next?.id ?? null };
  });
  server.post("/api/items/:id/split-requirements", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ space: z.string().optional(), note: z.string().max(4000).optional() }), req.body ?? {});
    const item = await requireItem(app, id, who(req), "write");
    const target = b.space ? (await getSpace(app, b.space)).id : item.spaceId;
    const allowed = await accessibleSpaces(app, who(req));
    if (allowed && !allowed.includes(target)) throw new HttpError(403, `不能访问空间 ${target}`);
    if (!await canWrite(app, who(req), target)) throw new HttpError(403, `无权修改空间 ${target}`);
    const { startReqSplit } = await import("../tasks/req-split.ts");
    return startReqSplit(app, { itemId: id, space: target, note: b.note, userId: who(req) });
  });
  server.post("/api/delegate", async (req) => {
    // `space` is where the task belongs (a repository or a project); `repos` the repositories it changes.
    const sync = z.object({ pull: z.boolean().optional(), onto: z.string().optional(), mode: z.enum(["merge", "rebase"]).optional(), fetch: z.boolean().optional() });
    const b = q(z.object({ space: z.string(), repos: z.array(z.string()).optional(), task: z.string().min(1), checkCommand: z.string().optional(), maxRounds: z.number().int().min(1).max(50).optional(), fromBranch: z.string().optional(), branch: z.string().trim().max(200).optional(), itemId: z.string().optional(), sync: sync.optional(), syncOnly: z.boolean().optional(), parallel: z.boolean().optional() }), req.body);
    if (b.sync && !b.sync.pull && !b.sync.onto) throw new HttpError(400, "同步要选拉取或合并 / 变基到哪个分支");
    const userId = who(req);
    const s = await getSpace(app, b.space);
    // Each repository asked for, before a business space is turned into the one under it.
    for (const id of b.repos?.length ? b.repos : [s.id]) await requirePerm(app, userId, "code.delegate", id);
    await requirePerm(app, userId, "space.read", s.id);
    const repos = (await codeRepos(app, s.id, b.repos)).map((r) => r.id);
    const fromBranches = b.fromBranch ? Object.fromEntries(repos.map((id) => [id, b.fromBranch!])) : undefined;
    const branchNames = b.branch ? Object.fromEntries(repos.map((id) => [id, b.branch!])) : undefined;
    // A new delegation gets a new branch; only one that works on an existing branch can meet another.
    const onBranch = b.fromBranch ?? b.branch;
    if (!b.parallel && onBranch) {
      const { openDelegationOn } = await import("../review/review-fix.ts");
      const open = await openDelegationOn(app, repos, onBranch, userId);
      if (open) throw new HttpError(409, `分支 ${onBranch} 上已有没确认的交办「${open.title}」（${open.id}），在它上面接着改，或者先确认 / 丢弃它`);
    }
    if (b.itemId && (await getItem(app, b.itemId)).userId !== userId) throw new HttpError(403, "不能使用他人的事项");
    // Another repository than the item's code: the item is background only.
    const scoped = await workItem(app, b.itemId, repos);
    const r = await queueCodeWork(app, { spaceId: await businessOf(app, s.id), title: b.task.split("\n")[0].slice(0, 80), input: { task: b.task, checkCommand: b.checkCommand, repos, fromBranches, branchNames, ...scoped, ...(b.sync ? { sync: b.sync, syncOnly: !!b.syncOnly } : {}), ...(b.maxRounds && !b.syncOnly && app.config.agents.autoAdvance.taskLoop ? { maxRounds: b.maxRounds } : {}) }, userId });
    return r;
  });

  // ------------------------------------------------------------------- code review (docs/v2/loops/coding/review.md)
  server.get("/api/review-settings", async (req) => dbRead(async () => {
    const { reviewChecks } = await import("../review/review.ts");
    const checks = await seqMap(reviewChecks(app), async (c) => {
      let ai: { profile: string; model?: string; effort?: string } | null = null;
      try {
        const spec = c.builtin ? null : readAgentSpec(app, c.name);
        const p = await resolveRunProfile(app, { userId: who(req), actor: spec ? { spec } : { role: c.name as RoleName }, profileId: c.builtin ? app.config.agents.roles[c.name] : undefined });
        ai = { profile: p.id, model: p.model, effort: p.effort };
      } catch { /* missing profile or backend: shown as such */ }
      return { ...c, ai };
    });
    const specs = listAgentSpecs(app).filter((s) => !checks.some((c) => c.name === s.name)).map((s) => ({ name: s.name, description: s.description }));
    return { rereviewAllEvery: app.config.review.rereviewAllEvery, codeRounds: app.config.agents.autoAdvance.codeRounds, rotation: app.config.review.rotation ?? [], excludedModels: app.config.review.excludedModels ?? [], crossFamily: app.config.review.crossFamily ?? "prefer", sessions: app.config.review.sessions ?? "auto", checks, specs };
  }));
  server.put("/api/review-settings", async (req) => {
    const { validateReviewSettings } = await import("../review/review.ts");
    const settings = validateReviewSettings(app, req.body);
    const next = structuredClone(app.config);
    next.review = { ...settings, excludedModels: settings.excludedModels ?? app.config.review.excludedModels, lessons: app.config.review.lessons };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    await audit(app, who(req), "settings.update", "settings", { changes: { assistant: ["review"] } });
    return { ok: true };
  });
  server.get("/api/review-options", async () => {
    const { REVIEW_FIELDS, REVIEW_FIELD_HELP, REVIEW_OPS } = await import("../review/review.ts");
    return { fields: REVIEW_FIELDS, descriptions: REVIEW_FIELD_HELP, ops: REVIEW_OPS };
  });
  server.put("/api/runs/:id/findings/:fid", async (req) => {
    const p = req.params as { id: string; fid: string };
    await ownRun(app, req, p.id);
    const b = q(z.object({ decision: z.enum(["fix", "later", "wontfix"]).nullable(), note: z.string().max(2000).optional() }), req.body);
    const { setFindingDecision } = await import("../review/review-fix.ts");
    return setFindingDecision(app, p.id, Number(p.fid), b.decision, b.note);
  });
  // The owner's rewrite of a finding's suggestion (empty: back to the reviewer's).
  server.put("/api/runs/:id/findings/:fid/suggestion", async (req) => {
    const p = req.params as { id: string; fid: string };
    await ownRun(app, req, p.id);
    const b = q(z.object({ text: z.string().max(8000) }), req.body);
    const { setFindingSuggestion } = await import("../review/review-fix.ts");
    return setFindingSuggestion(app, p.id, Number(p.fid), b.text);
  });
  // The owner marks findings as taken on by later work on the branch (`by`: one of its rounds), or open again (null).
  server.put("/api/runs/:id/findings-fixed", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ ids: z.array(z.number().int()).min(1).max(200), by: z.string().max(40).nullable() }), req.body);
    const { markFindingsFixed } = await import("../review/review-fix.ts");
    return markFindingsFixed(app, id, b.ids, b.by, who(req));
  });
  // Split the requirement into change points for a review that has none (an earlier review), or
  // rework the split it has by the owner's note.
  server.post("/api/runs/:id/change-points", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ note: z.string().max(20000).optional(), revise: z.boolean().optional() }), req.body ?? {});
    const { requestSplit } = await import("../review/review-chain.ts");
    return requestSplit(app, id, { ...b, userId: who(req) });
  });
  // Write the code tour: nobody gets one without asking for it.
  server.post("/api/runs/:id/tour", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ note: z.string().max(4000).optional() }), req.body ?? {});
    return (await import("../tour/tour.ts")).requestTour(app, id, { ...b, userId: who(req) });
  });
  server.post("/api/runs/:id/tour/notes", async (req) => {
    const id = z.string().min(1).max(40), text = z.string().trim().min(1).max(4000);
    const b = q(z.discriminatedUnion("do", [
      z.object({ do: z.literal("step"), step: z.string().max(20) }),
      z.object({ do: z.literal("read"), key: id, on: z.boolean() }),
      z.object({ do: z.literal("add"), kind: z.enum(["fix", "ask"]), text, key: id.optional() }),
      z.object({ do: z.literal("edit"), id, text }),
      z.object({ do: z.literal("remove"), id }),
      z.object({ do: z.literal("keep"), id, on: z.boolean() }),
      z.object({ do: z.literal("sent"), ids: z.array(id).max(500), run: id }),
      z.object({ do: z.literal("draft"), text: z.string().max(60_000) }),
    ]), req.body);
    return (await tour()).changeTourNotes(...await tourReader(app, req), b);
  });
  server.post("/api/runs/:id/tour/questions", async (req) => {
    const b = q(z.object({ text: z.string().trim().min(1).max(4000), key: z.string().max(40).optional() }), req.body);
    return (await tour()).questionTour(...await tourReader(app, req), b);
  });
  // Try the change without one of its pieces: the repository's own check, in a workspace of its own.
  server.post("/api/runs/:id/tour/trials", async (req) => {
    await ownRun(app, req, (req.params as { id: string }).id);
    const b = q(z.object({ key: z.string().min(1).max(40), full: z.boolean().optional() }), req.body);
    return (await tour()).tryTour(...await tourReader(app, req), b);
  });
  // Re-review a branch review (agents/rereview.ts): the branch moved, the author answered, the owner has more to say.
  server.post("/api/runs/:id/rereview", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ note: z.string().max(8000).optional(), inputs: z.string().max(30000).optional() }), req.body ?? {});
    const { startRereview } = await import("../review/rereview.ts");
    const r = await startRereview(app, id, { note: b.note, inputs: b.inputs }, who(req));
    return { runId: r.id };
  });
  server.post("/api/runs/:id/review-sync/publish", async req => {
    const { id } = req.params as { id: string };
    await ownRun(app, req, id);
    if (who(req) !== OWNER) throw new HttpError(403, "须由本人发起发布");
    const b = q(z.object({ object: z.string().min(1).max(500), findings: z.array(z.number().int().positive()).min(1).max(500) }), req.body);
    return (await import("../review/review-sync.ts")).offerReviewPublish(app, id, b);
  });
  server.post("/api/runs/:id/review-sync/resolve", async req => {
    const { id } = req.params as { id: string };
    await ownRun(app, req, id);
    if (who(req) !== OWNER) throw new HttpError(403, "须由本人发起结束讨论");
    const b = q(z.object({ findings: z.array(z.number().int().positive()).min(1).max(500) }), req.body);
    return (await import("../review/review-sync.ts")).offerReviewResolve(app, id, b.findings);
  });
  server.post("/api/runs/:id/review-sync/refresh", async req => {
    const { id } = req.params as { id: string };
    await ownRun(app, req, id);
    return (await import("../review/review-sync.ts")).refreshThreads(app, { runId: id, viewer: who(req) });
  });
  // The comment a finding was posted as on the platform the change is reviewed on, and its state.
  server.put("/api/runs/:id/findings/:fid/external", async (req) => {
    const { id, fid } = req.params as { id: string; fid: string };
    await ownRun(app, req, id);
    const b = q(z.object({ url: z.string().url().max(1000), ref: z.string().max(200).optional(), object: z.string().max(200).optional(), state: z.enum(["open", "resolved", "replied", "outdated"]).default("open") }), req.body);
    const { earlierReviews, setFindingExternal } = await import("../review/rereview.ts");
    const runs = new Set([id, ...await earlierReviews(app, id)]);
    return setFindingExternal(app, Number(fid), b, (codeRunId) => runs.has(codeRunId));
  });
  server.post("/api/runs/:id/fix", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({
      findingIds: z.array(z.number().int()).max(200),
      text: z.string().max(20000).optional(),
      // The next rounds' review (code-steer.ts RoundReview) and the functional reviewer's AI for them.
      review: z.object({ checks: z.array(z.string()).optional(), split: z.boolean().optional(), rotate: z.boolean().optional() }).optional(),
      reviewAi: z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() }).optional(),
      applyFirst: z.boolean().optional(),
      // Findings of other reviews of the same branch are among findingIds (review-fix.ts sameBranchWork).
      withSameBranch: z.boolean().optional(),
    }), req.body);
    const { validateExecution } = await import("../../../kernel/agent/execution.ts");
    const reviewExecution = b.reviewAi ? await validateExecution(app, { ...b.reviewAi, source: "user", reason: "本人在网页上按评审修改时指定" }, who(req)) : undefined;
    const { startFix } = await import("../review/review-fix.ts");
    // The owner picked the findings on the review's page: their own hand, also on a branch someone else wrote.
    return startFix(app, id, { findingIds: b.findingIds, text: b.text, review: b.review, reviewExecution, applyFirst: b.applyFirst, withSameBranch: b.withSameBranch, ownHand: true }, who(req));
  });
  // The owner's words for a delegation while it runs, and the review its rounds get from now on (code-steer.ts).
  server.post("/api/runs/:id/notes", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ text: z.string().min(1).max(20000) }), req.body);
    const { isTaskWork } = await import("../tasks/code-tasks.ts");
    if (await isTaskWork(app, id)) {
      const made = await (await import("../code-loop.ts")).ownerNote(app, id, b.text, who(req));
      if (made) return { runId: made.next?.id ?? id, stage: "task", task: made.task };
    }
    const { addCodeNote } = await import("../code-steer.ts");
    return addCodeNote(app, id, b.text, who(req));
  });
  server.put("/api/runs/:id/round-review", async (req) => {
    const id = (req.params as { id: string }).id;
    await ownRun(app, req, id);
    const b = q(z.object({ checks: z.array(z.string()).optional(), split: z.boolean().optional(), rotate: z.boolean().optional() }), req.body);
    const { setRoundReview } = await import("../code-steer.ts");
    return setRoundReview(app, id, b);
  });
}

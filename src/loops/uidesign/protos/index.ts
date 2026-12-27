/**
 * Prototypes made in a business repository (docs/v2/loops/ui-design.md §6.1, §6.5): a branch `proto/<id>`
 * cut from the repository's main line in a leased workspace, changed by the profile
 * `uidesign-prototyper` on the real pages, looked at through the repository's own preview command
 * (its mock scenes picked in the address). Each version the prototyper hands in is committed, kept to
 * the folders the repository allows, and gets the light checks: the repository's quick check, every
 * scene opens, the source check, and a screenshot and page check per scene where this machine can take
 * one (`setSceneCapture`). The person who started it, or the designer of the brief it came from,
 * confirms a version on a card; the confirmed one is the baseline for coding and review, and a
 * delivery package goes onto the item (or the run's artifacts).
 *
 * One prototype is one conversation with its prototyper: later requests continue the same agent
 * session, in the same workspace, with the dev server still up. Each turn is an `agent` run marked
 * `uidesign.proto` (agents/jobs.ts hands it here); the first run that leased the workspace holds it
 * (`holder_run_id`) and the preview is recorded under it, so its link stays the same.
 */

import { seqMap } from "../../../core/seq.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { defaultBaseRef, git, resolveRef } from "../../../core/git.ts";
import { getSpace, type Space } from "../../../core/spaces.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { cancelAsk, createAsk, registerAskHandler } from "../../../kernel/asks/asks.ts";
import { createRun, getRun, setRunOutput, type RunContext } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../../coding/branch/worktree-index.ts";
import { addTree, guardResumedTree, leasedTo, leaseWorkspace, releaseWorkspace, workDirOf } from "../../coding/branch/workspaces.ts";
import type { ViewComponent } from "../../../kernel/asks/ui-blocks.ts";
import { inProtoPaths, repoProtoGaps, type RepoProto } from "./repo-proto.ts";
import type { HandoffArgs, SnapshotArgs } from "./proto-args.ts";
import { PROTOTYPER, type ProtoStatus, type ProtoHandoff, type UiProto, type ProtoChecks, type ProtoVersion, getProto, versionOf, touch, readable, readProtoHead, protoVersions, versionOptions, protoOfRun } from "./store.ts";
import { capture, NO_CAPTURE, QUICK_MS, protoConventions, errorsOf, checkScenes, checksLine, versionText, withSceneLinks, versionMessage } from "./scenes.ts";

export { PROTOTYPER, type ProtoStatus, type ProtoCarrier, type ProtoHandoff, type ProtoStage, type ProtoStageRecord, type ProtoPromote, type UiProto, type ProtoScene, type ProtoChecks, type ProtoVersion, getProto, protoVersions, versionOf, readProtoHead, readProto, listProtos, versionOptions, protoOfRun } from "./store.ts";
export { type SceneShot, type SceneCapture, setSceneCapture, sceneCapture, NO_CAPTURE, setProtoWaitForTests, protoConventions, protoSpecChoice, loadProtoSpec, sceneLink, withSceneLinks, sceneLinkHint } from "./scenes.ts";

// ---- starting and continuing --------------------------------------------------------------------

export type StartInput = {
  userId: string;
  repoSpace: string;
  title: string;
  /** What to make; or a brief's id (uidesign_briefs), whose background, flow and states become it. */
  brief?: string;
  itemId?: string;
  fromBranch?: string;
  /** Where its versions are said: the conversation it was started from. */
  conversationId?: string | null;
  /** `repo` (default): on the business repository's real pages. `page`: a standalone page in the prototype workspace (`uidesign.playground`). */
  carrier?: "repo" | "page";
  /** Two to four ways to make side by side for someone to pick from; a brief still waiting for its choice brings its own. */
  options?: ProtoOption[];
};
export type ProtoOption = { label: string; note?: string };

/** What the prototyper is told when several ways are wanted (part of the prototype's request). */
function optionsTask(options: ProtoOption[]): string {
  return [
    "## 并排做出这几种做法",
    options.map((o, i) => `${i + 1}. **${o.label}**${o.note ? `：${o.note}` : ""}`).join("\n"),
    [
      "这几种做法都做出来给人挑，不要自己先选一种。",
      "- 同一个页面用一个地址参数切做法（如 ?variant=a、?variant=b）：页面读这个参数决定渲染哪一种，不带参数时是第一种。几种做法共用的部分只写一遍",
      "- 每种做法先只做最能看出差别的一两个状态，不用把所有状态都铺开",
      "- 交版本时每种做法的每个状态各一个场景：`option` 原样写上面那种做法的名字，`path` 带上切做法的参数；几种做法共用一个 Mock 场景时，`name` 各起各的，`value` 写共用的那个场景名",
      "- 这一版不用确认，也先不交交付说明：选定一种后会再让你收敛成那一种，补全状态，那一版才确认",
    ].join("\n"),
  ].join("\n\n");
}

/** May this person start a prototype in this repository, and work on one there. */
async function mayProto(app: App, userId: string, repo: string) {
  return userId === OWNER || await can(app, userId, "uidesign.proto", repo);
}

/**
 * Start a prototype: checked here (the repository's conventions, who may, a member's sandbox), then the
 * prototyper's first run is queued; its workspace and branch are made when it starts.
 */
export async function startProto(app: App, s: StartInput): Promise<{ proto: UiProto; runId: string }> {
  const { previewCommands } = await import("../../../kernel/preview/previews.ts");
  const carrier = s.carrier ?? "repo";
  let repo = await getSpace(app, s.repoSpace);
  let home: string | null = null;
  if (carrier === "page") {
    // A standalone page: the prototype workspace the space (or its business space) names; no repoProto needed.
    const { playgroundFor, playgroundGaps } = await import("./playground.ts");
    const pg = await playgroundFor(app, repo.id);
    if (!pg) throw new HttpError(400, `空间 ${repo.name}（${repo.id}）还没有原型工作区：在它（或所属业务空间）的设置里加 uidesign.playground，指向团队的原型工作区仓库空间`);
    const gaps = playgroundGaps(pg.repo, pg.cfg, pg.repo ? previewCommands(pg.repo.settings) : []);
    if (gaps.length) throw new HttpError(400, `原型工作区还不能出独立页面：\n- ${gaps.join("\n- ")}`);
    repo = pg.repo!;
    home = pg.home.id;
  } else {
    const gaps = repoProtoGaps(repo, previewCommands(repo.settings));
    if (gaps.length) throw new HttpError(400, `仓库空间 ${repo.name}（${repo.id}）还不能出原型：\n- ${gaps.join("\n- ")}\n仓库空间的设置里补上 uidesign.repoProto（原型约定）后再发起。${repo.kind === "repo" ? "" : "和现有代码没关系的页面可以用 carrier=page 做独立页面。"}`);
  }
  if (!await mayProto(app, s.userId, repo.id)) throw new HttpError(403, `${await userName(app, s.userId)}在 ${repo.name} 没有“发起原型”的权限（uidesign.proto），请本人在成员设置里按仓库打开`);
  if (s.userId !== OWNER) {
    const { sandboxSupport } = await import("../../../kernel/agent/sandbox/sandbox.ts");
    const sb = sandboxSupport();
    if (!sb.ok) throw new HttpError(403, `成员发起的原型要在沙箱里跑，这台机器不能把成员的运行放进沙箱（${sb.reason ?? "没有可用的沙箱"}），请本人发起`);
  }
  let request = s.brief?.trim() || s.title;
  let briefId: string | null = null;
  let designer: string | null = null;
  let itemId = s.itemId ?? null;
  let options = s.options ?? [];
  if (s.brief && /^udb[\w-]+$/.test(s.brief.trim())) {
    const { readBrief } = await import("../briefs.ts");
    const b = await readBrief(app, s.userId, s.brief.trim());
    briefId = b.id;
    designer = b.designer;
    itemId ??= b.itemId;
    request = [`背景：${b.background}`, `链路：${b.flow}`, b.states.length ? `状态：\n${b.states.map((x) => `- ${x}`).join("\n")}` : "", b.decide ? `要定的那一点：${b.decide}` : "", b.decision ? `设计同学的决定：${b.decision}` : "", b.answer ? `照规范的做法：${b.answer}` : ""].filter(Boolean).join("\n");
    // A brief still waiting for the designer's choice: its ways are made side by side for them to pick from.
    if (!options.length && b.covered === "choice" && b.status === "waiting") options = b.options.map((o) => ({ label: o.label, ...(o.note ? { note: o.note } : {}) }));
  }
  if (options.length === 1) throw new HttpError(400, "options 给两到四种做法；只有一种时不用写");
  if (new Set(options.map((o) => o.label)).size !== options.length) throw new HttpError(400, "options 里的做法名字不能重复");
  if (options.length) request = `${request}\n\n${optionsTask(options)}`;
  const id = newId("udp");
  const at = now();
  const space = home ?? repo.parentId ?? repo.id;
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,null,'drafting',0,null,null,null,null,null,null,?,?)`,
    id, space, repo.id, s.title, request, s.userId, s.conversationId ?? null, itemId, briefId, designer, carrier, `proto/${id}`, at, at);
  const r = await queueTurn(app, await getProto(app, id), null, s.fromBranch);
  return { proto: await getProto(app, id), runId: r };
}

/** A later request for the same prototype: the same agent session, workspace and dev server. */
export async function continueProto(app: App, userId: string, id: string, text: string): Promise<{ proto: UiProto; runId: string }> {
  const p = await getProto(app, id);
  if (!await readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  if (userId !== p.createdBy && userId !== p.designer && !await mayProto(app, userId, p.repoSpaceId)) throw new HttpError(403, "只有发起人、简报里的设计同学或有“发起原型”权限的人能让处理者接着改");
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  const busy = p.runId ? (await one<{ status: string }>(app.db, "select status from runs where id = ?", p.runId))?.status : null;
  if (busy === "queued" || busy === "running") throw new HttpError(409, `处理者还在做上一个要求（运行 ${p.runId}），做完再提`);
  const runId = await queueTurn(app, p, text.trim());
  return { proto: await getProto(app, id), runId };
}

async function queueTurn(app: App, p: UiProto, ask: string | null, fromBranch?: string): Promise<string> {
  const r = await createRun(app, {
    kind: "agent", spaceId: p.repoSpaceId, userId: p.createdBy, title: `原型：${truncate(p.title, 60)}${ask ? "（接着改）" : ""}`,
    input: { spec: PROTOTYPER, task: ask ?? p.request, uidesignProto: { id: p.id, ...(ask ? { ask } : {}), ...(fromBranch ? { fromBranch } : {}) }, spaces: [...new Set([p.spaceId, p.repoSpaceId])] },
  });
  await touch(app, p.id, { runId: r.id });
  return r.id;
}

const branchTip = (root: string, branch: string) => git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).stdout.trim() || null;

/**
 * The prototype's workspace: the holder's lease when it still has it, else a slot leased now (by this
 * run, which becomes the holder) with the prototype's branch checked out: made from `fromBranch` (or
 * the repository's main line) the first time.
 */
async function ensureWorkspace(app: App, p: UiProto, runId: string, repo: Space, fromBranch: string | undefined, log: (t: string) => void): Promise<WorktreeRef> {
  if (p.holderRunId) {
    const wt = (((await getRunSafe(app, p.holderRunId))?.output.worktrees ?? []) as WorktreeRef[]).find((w) => w.space === repo.id);
    if (wt && existsSync(wt.path) && (!wt.slot || leasedTo(app, wt.slot) === p.holderRunId)) {
      await guardResumedTree(app, repo.rootPath!, runId, wt);
      return wt;
    }
  }
  const root = repo.rootPath!;
  const path = join(app.runsDir, runId, "work", repo.id);
  const slot = await leaseWorkspace(app, repo, runId, path, log);
  let base = p.base;
  const tip = branchTip(root, p.branch);
  if (!tip && !base) {
    const from = fromBranch?.trim() || defaultBaseRef(root) || "HEAD";
    const at = resolveRef(root, from);
    if (!at) {
      if (slot) releaseWorkspace(runId, { path, slot: slot.path });
      throw new HttpError(400, `${repo.id} 里没有 ${from}`);
    }
    base = at.commit;
  }
  if (!slot) {
    mkdirSync(join(app.runsDir, runId, "work"), { recursive: true });
    git(root, ["worktree", "prune"]);
    const made = await addTree(app, root, runId, path, tip ?? base!);
    if (!made.ok) throw new Error(`在 ${repo.id} 建工作区失败：${made.stderr.trim().slice(0, 300)}`);
  }
  const dir = workDirOf({ path });
  // On its branch; when that is checked out elsewhere (an old slot), detached at its tip, the branch moved after each commit.
  const placed = tip ? git(dir, ["checkout", "-q", p.branch]) : git(dir, ["checkout", "-q", "-b", p.branch, base!]);
  if (!placed.ok) {
    const detached = git(dir, ["checkout", "-q", "--detach", tip ?? base!]);
    if (!detached.ok) throw new Error(`没能切到原型分支 ${p.branch}：${placed.stderr.trim().slice(0, 300)}`);
    if (!tip) git(root, ["branch", p.branch, base!]);
  }
  const wt: WorktreeRef = { space: repo.id, path, branch: p.branch, base: base ?? tip!, ...(slot ? { slot: slot.path } : {}) };
  await touch(app, p.id, { holderRunId: runId, base: base ?? tip! });
  await setRunOutput(app, runId, { worktrees: [wt] });
  log(`原型的工作区：${workDirOf(wt)}（分支 ${p.branch}）`);
  return wt;
}

async function getRunSafe(app: App, id: string) {
  try {
    return await getRun(app, id);
  } catch {
    return null;
  }
}

/** The prototype's preview, under its own id so its link stays the same; a word on what happened. */
async function ensurePreview(app: App, p: UiProto, holder: string, cfg: RepoProto): Promise<{ id: string | null; note: string }> {
  const { previewRoute, startPreview, previewBasePath } = await import("../../../kernel/preview/previews.ts");
  const id = p.previewId ?? `pv${randomBytes(6).toString("hex")}`;
  const state = (await previewRoute(app, id)).state;
  if (state === "running" || state === "starting") return { id, note: `预览在跑（${previewBasePath(id)}），改完的文件开发服务会热更新。` };
  try {
    await startPreview(app, { run: holder, space: p.repoSpaceId, name: cfg.command }, id);
    await touch(app, p.id, { previewId: id });
    return { id, note: `已用预览命令“${cfg.command}”起开发服务（预览 ${id}），交版本时宿主会按场景打开检查。` };
  } catch (e) {
    return { id: p.previewId, note: `预览没起来：${(e as Error).message}。交版本时场景没法检查，先在工作区里自己跑起来看。` };
  }
}

/** One turn of the prototyper (an `agent` run marked `uidesign.proto`, agents/jobs.ts). */
export async function runProtoTurn(ctx: RunContext) {
  const { app } = ctx;
  const mark = ctx.run.input.uidesignProto as { id: string; ask?: string; fromBranch?: string };
  let p = await getProto(app, mark.id);
  if (p.status === "dropped") throw new Error("这个原型已经放弃了");
  await touch(app, p.id, { runId: ctx.run.id });
  const repo = await getSpace(app, p.repoSpaceId);
  const cfg = await protoConventions(app, p);
  if (!cfg?.command) throw new Error(p.carrier === "page" ? `原型工作区 ${repo.id} 没有预览命令了` : `仓库空间 ${repo.id} 的原型约定（uidesign.repoProto）不见了`);
  const log = (text: string) => ctx.event("status", { text });
  const wt = await ensureWorkspace(app, p, ctx.run.id, repo, mark.fromBranch, log);
  p = await getProto(app, p.id);
  if (p.holderRunId !== ctx.run.id) await ctx.output({ worktrees: [wt] });
  const preview = await ensurePreview(app, p, p.holderRunId!, cfg);
  log(preview.note);
  const { readAgentSpec } = await import("../../../kernel/agent/prompt/specs.ts");
  const { runRole } = await import("../../../kernel/agent/run/runner.ts");
  const { replyOf } = await import("../../../kernel/agent/types.ts");
  const spec = readAgentSpec(app, PROTOTYPER);
  const before = p.version;
  // A later request in a new session (none kept, or it could not be continued) brings the prototype's own task along.
  const fresh = async () => mark.ask ? `${await firstTask(app, p, repo, cfg, wt, preview.note)}\n\n---\n\n${continueTask(p, mark.ask)}` : await firstTask(app, p, repo, cfg, wt, preview.note);
  const go = async (resume?: string) => runRole(app, {
    role: "assistant", spec, spaceId: repo.id, spaces: [...new Set([p.spaceId, repo.id])], task: resume ? continueTask(p, mark.ask ?? p.request) : await fresh(), runId: ctx.run.id,
    cwd: workDirOf(wt), worktrees: [wt], requireSandbox: p.createdBy !== OWNER, requiresLocal: true,
    addTools: ["uidesign_proto_snapshot", "uidesign_proto_handoff", "uidesign_proto_comments", "uidesign_lint"],
    signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), resumeSessionId: resume, persistSession: true,
  });
  let r;
  try {
    r = await go(p.sessionId ?? undefined);
  } catch (e) {
    if (!p.sessionId || ctx.signal.aborted || (e as Error).message === "CANCELLED") throw e;
    ctx.event("status", { text: "接不上原型处理者上一轮的会话，改用新会话" });
    r = await go(undefined);
  }
  if (r.sessionId) await touch(app, p.id, { sessionId: r.sessionId });
  const answer = replyOf(r).trim() || "（没有输出）";
  // A turn that ended without a new version: what it said goes where the prototype is followed.
  const after = await getProto(app, p.id);
  if (after.version === before) await say(app, after, `原型「${after.title}」这一轮没有交新版本。处理者说：\n\n${truncate(answer, 3000)}`);
  return { answer, ...(r.sessionId ? { sessionId: r.sessionId } : {}), ai: r.ai };
}

async function firstTask(app: App, p: UiProto, repo: Space, cfg: RepoProto, wt: WorktreeRef, previewNote: string) {
  const who = p.createdBy === OWNER ? "本人" : await userName(app, p.createdBy);
  if (p.carrier === "page") return pageTask(app, p, repo, cfg, wt, previewNote, who);
  return [
    `# 原型：${p.title}`,
    p.request,
    `发起人：${who}${p.designer && p.designer !== p.createdBy ? `；简报里的设计同学：${p.designer === OWNER ? "本人" : await userName(app, p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
    "## 仓库的原型约定",
    [
      `- 工作目录：${workDirOf(wt)}（仓库 ${repo.name}，分支 ${p.branch}，从 ${(p.base ?? "").slice(0, 10)} 开出）。不要提交、不要推送：交版本时宿主提交`,
      `- 只能改这些目录：${(cfg.paths ?? []).join("、")}。改了别处的文件，这一版不收`,
      cfg.scenes?.length ? `- 场景在：${cfg.scenes.join("、")}。每个状态做成一个场景` : "- 仓库没写场景在哪：按仓库的原型技能做，每个状态做成一个场景",
      cfg.sceneParam ? `- 地址里选场景：${cfg.sceneParam}（{scene} 换成场景名）` : "",
      cfg.quickCheck ? `- 每版宿主都跑快速检查：${cfg.quickCheck}` : "",
      cfg.skill ? `- 仓库自己的原型做法：技能 ${cfg.skill}，动手前先用 read_skill 读` : "",
    ].filter(Boolean).join("\n"),
    `## 预览\n\n${previewNote}`,
    "## 交版本\n\n一版做完调 `uidesign_proto_snapshot`（note 写这一版改了什么、还差什么；scenes 列每个场景的名字和页面路径）。宿主会核对改动范围、跑快速检查、逐个场景打开、做源码检查，结果回给你；有没过的检查自己决定改不改（技能里写了最多改几轮）。最后一版存下后、确认前，用 `uidesign_proto_handoff` 交一次交付说明。",
  ].filter(Boolean).join("\n\n");
}

/** The first task of a standalone page (loops/uidesign/protos/playground.ts): its own folder, data written in, states by an address parameter. */
async function pageTask(app: App, p: UiProto, repo: Space, cfg: RepoProto, wt: WorktreeRef, previewNote: string, who: string) {
  const dir = `protos/${p.id}/`;
  const param = (cfg.sceneParam ?? "state={scene}").split("=")[0];
  return [
    `# 原型（独立页面）：${p.title}`,
    p.request,
    `发起人：${who}${p.designer && p.designer !== p.createdBy ? `；简报里的设计同学：${p.designer === OWNER ? "本人" : await userName(app, p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
    "## 原型工作区",
    [
      `- 工作目录：${workDirOf(wt)}（原型工作区 ${repo.name}，分支 ${p.branch}，从 ${(p.base ?? "").slice(0, 10)} 开出）。不要提交、不要推送：交版本时宿主提交`,
      `- 这个原型是 ${dir} 下的一个页面。只能改这个目录，别处的文件（模板、依赖、别的原型）一个也不要动，改了这一版不收。先看工作区的 README 和模板（组件库、路由、页面模式的样板），照模板建`,
      "- 数据和状态流转直接写在页面里，不接 Mock、不连接口；数据写成看得出是示例的",
      `- 每个状态一个地址参数：${param}=<状态名>（如 ?${param}=empty），页面读这个参数切到对应的数据和状态。交版本时 scenes 的 name 就是状态名，path 是页面路径（如 /${dir}）`,
      cfg.quickCheck ? `- 每版宿主都跑快速检查：${cfg.quickCheck}` : "",
    ].filter(Boolean).join("\n"),
    `## 预览\n\n${previewNote}`,
    "## 交版本\n\n一版做完调 `uidesign_proto_snapshot`（note 写这一版改了什么、还差什么；scenes 列每个状态的名字和页面路径）。宿主会核对改动范围、跑快速检查、逐个状态打开、做源码检查，结果回给你。最后一版存下后、确认前，用 `uidesign_proto_handoff` 交一次交付说明（页面里写死的数据对应的接口，写进 apis）。做法见技能 uidesign-prototype 的“独立页面”一节。",
  ].join("\n\n");
}

function continueTask(p: UiProto, ask: string) {
  return `# 原型「${p.title}」的新要求\n\n${ask}\n\n（现在是第 ${p.version} 版${p.status === "confirmed" ? `，第 ${p.confirmedVersion} 版已经确认过；交新一版后要重新确认` : ""}。改完照旧用 uidesign_proto_snapshot 交新一版。）`;
}

// ---- a version ----------------------------------------------------------------------------------

export { handoffArgs, snapshotArgs, type HandoffArgs, type SnapshotArgs } from "./proto-args.ts";

async function protoWorktree(app: App, p: UiProto): Promise<WorktreeRef> {
  const wt = p.holderRunId ? (((await getRunSafe(app, p.holderRunId))?.output.worktrees ?? []) as WorktreeRef[]).find((w) => w.space === p.repoSpaceId) : undefined;
  if (!wt || !existsSync(wt.path)) throw new HttpError(409, "原型的工作区已经不在了");
  return wt;
}

/** Files changed on the prototype's branch since its base, the working tree included (untracked files too). */
function changedFiles(dir: string, base: string): string[] {
  const tracked = git(dir, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", base]).stdout.split("\0");
  const untracked = git(dir, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

/**
 * Hand in a version (`uidesign_proto_snapshot`): the changes must stay in the prototype's folders (else
 * nothing is kept and the files are named); then committed, checked, stored, said in the prototype's
 * conversation, with a card to confirm it. Failed checks are said as they are: the version is kept,
 * marked as having failed checks, and the prototyper decides whether to change it.
 */
export async function snapshotProto(app: App, runId: string, a: SnapshotArgs): Promise<string> {
  const p = await protoOfRun(app, runId);
  const repo = await getSpace(app, p.repoSpaceId);
  const cfg = await protoConventions(app, p);
  if (!cfg?.paths?.length) throw new HttpError(409, `仓库空间 ${repo.id} 的原型约定（uidesign.repoProto.paths）不见了`);
  const wt = await protoWorktree(app, p);
  const dir = workDirOf(wt);
  const base = p.base ?? wt.base;
  const changed = changedFiles(dir, base);
  const outside = changed.filter((f) => !inProtoPaths(f, cfg.paths!));
  if (outside.length)
    throw new HttpError(400, `这一版不收：下面的文件不在原型可以改的目录里（${cfg.paths.join("、")}）：\n${outside.slice(0, 40).map((f) => `- ${f}`).join("\n")}${outside.length > 40 ? `\n- 另有 ${outside.length - 40} 个` : ""}\n把它们改回去（已有的文件 git checkout ${base.slice(0, 10)} -- <文件>，新加的删掉），再交。`);
  if (!changed.length) throw new HttpError(400, "工作区相对基线还没有改动，没有可交的版本");
  const names = new Set<string>();
  for (const s of a.scenes) {
    if (names.has(s.name)) throw new HttpError(400, `场景 ${s.name} 写了两次`);
    names.add(s.name);
  }
  // Several ways side by side: every scene says which one, by the names the brief's card offers.
  const named = [...new Set(a.scenes.map((s) => s.option).filter((o): o is string => !!o))];
  if (named.length && a.scenes.some((s) => !s.option)) throw new HttpError(400, "并排做几种做法时，每个场景都要写 option（演示的是哪一种）");
  if (named.length && p.briefId) {
    const { waitingOptions } = await import("../briefs.ts");
    const offered = await waitingOptions(app, p.briefId);
    const unknown = offered ? named.filter((o) => !offered.includes(o)) : [];
    if (unknown.length) throw new HttpError(400, `场景的 option 要原样写简报里做法的名字（${offered!.join("、")}），这几个对不上：${unknown.join("、")}`);
  }
  // Commit what is there (the prototyper does not commit), then keep the branch at it.
  git(dir, ["add", "-A"]);
  const previous = p.version ? await versionOf(app, p.id, p.version) : null;
  const staged = git(dir, ["diff", "--cached", "--quiet"]);
  if (!staged.ok) {
    const { identity } = await import("../../coding/branch/code-branch.ts");
    const seq = p.version + 1;
    const c = git(dir, [...identity(dir), "commit", "-q", "--no-verify", "-m", `原型 ${p.id} 第 ${seq} 版：${truncate(a.note.split("\n")[0], 72)}`]);
    if (!c.ok) throw new HttpError(500, `提交失败：${c.stderr.trim().slice(0, 300)}`);
  }
  const commit = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  if (previous && previous.commit === commit) throw new HttpError(400, `和第 ${previous.seq} 版没有区别：先改，再交新一版`);
  if (git(dir, ["symbolic-ref", "-q", "HEAD"]).stdout.trim() !== `refs/heads/${p.branch}`) git(dir, ["update-ref", `refs/heads/${p.branch}`, commit]);
  const seq = p.version + 1;

  // The repository's quick check.
  let quick: ProtoChecks["quick"] = null;
  if (cfg.quickCheck) {
    const { repositoryCommand } = await import("../../coding/code.ts");
    const c = await repositoryCommand(app, await getRun(app, runId), wt, cfg.quickCheck, AbortSignal.timeout(QUICK_MS), QUICK_MS);
    quick = { command: cfg.quickCheck, ok: c.code === 0, code: c.code, ms: c.ms, tail: c.output.slice(-3000) };
  }

  // The source check over the prototype's changes.
  let lint: ProtoChecks["lint"];
  try {
    const { lintWorkspaces } = await import("../lint.ts");
    const l = await lintWorkspaces(app, [{ dir, space: repo.id, base }], {});
    lint = l.result ? { errors: errorsOf(l.result.findings), warns: l.result.findings.length - errorsOf(l.result.findings), files: l.result.files, text: l.text.slice(0, 6000) } : { skipped: l.text.slice(0, 500) };
  } catch (e) {
    lint = { skipped: `源码检查没跑成：${(e as Error).message}` };
  }

  // Each scene: opens, then its screenshot and page check where this machine can take them.
  const scenes = await checkScenes(app, p, cfg, a.scenes, seq, runId);
  const opened = scenes.filter((s) => s.opened === true).length;
  const failed = scenes.filter((s) => s.opened === false).length;
  const pageErrors = scenes.reduce((n, s) => n + (s.page?.errors ?? 0), 0);
  const pageWarns = scenes.reduce((n, s) => n + (s.page?.warns ?? 0), 0);
  const captured = scenes.filter((s) => s.shot || s.page).length;
  const checks: ProtoChecks = {
    quick, lint,
    pages: { captured, errors: pageErrors, warns: pageWarns, ...(capture ? {} : { note: NO_CAPTURE }) },
    scenes: { total: scenes.length, opened, failed, unchecked: scenes.length - opened - failed },
  };
  const failing = (!!quick && !quick.ok) || ("errors" in lint && lint.errors > 0) || failed > 0 || pageErrors > 0;
  const files = git(dir, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", base, commit]).stdout.split("\n").filter(Boolean);
  const vid = newId("udv");
  const at0 = now();
  await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,null,null,null,?,?)`, vid, p.id, seq, commit, runId, a.note, JSON.stringify(scenes), JSON.stringify(checks), JSON.stringify(files), failing ? 1 : 0, at0, at0);
  // A new version takes the place of the one before: its cards go, and a confirmed prototype is open again.
  if (previous) for (const ask of previous.askIds) await cancelAsk(app, ask, `第 ${seq} 版已经交了`);
  await touch(app, p.id, { version: seq, status: "review" });
  const fresh = await getProto(app, p.id);
  const version = (await versionOf(app, p.id, seq))!;
  // Several ways side by side are picked from, not confirmed: the version that keeps the one picked is.
  const side = versionOptions(version);
  const asks = side.length ? [] : await confirmCards(app, fresh, version);
  await run(app.db, "update uidesign_proto_versions set ask_ids = ?, updated_at = ? where id = ?", JSON.stringify(asks), now(), vid);
  // Comments (comments.ts): what the prototyper marked done is recorded at this version, the rest of its batch is open again.
  const comments = await import("../comments.ts");
  const batch = await comments.settleCommentBatch(app, p.id, runId, seq);
  await say(app, fresh, [versionMessage(app, fresh, version), batch, comments.COMMENT_HINT].filter(Boolean).join("\n\n"), { uidesignProto: fresh.id, version: seq });
  await comments.noteVersionMessage(app, fresh, seq);
  if (side.length && fresh.briefId) {
    // The designer's card of the brief now carries each way's link and screenshot (briefs.ts).
    const { protoOptionsReady } = await import("../briefs.ts");
    await protoOptionsReady(app, fresh, version).catch((e: Error) => console.warn(`[omem] 原型的几种做法没能挂到简报上：${e.message}`));
  }
  return [versionText(fresh, version), batch].filter(Boolean).join("\n\n");
}

/** Said where the prototype is followed: its conversation, else a notice to whoever started it. */
export async function say(app: App, p: UiProto, text: string, meta: Record<string, unknown> = {}) {
  const { findThread } = await import("../../../kernel/agent/session/threads.ts");
  if (p.conversationId && await findThread(app, p.conversationId)) {
    // Kept in the conversation (the web), and sent on to its channel (Feishu) when it has one.
    const { deliverToThread } = await import("../../../kernel/agent/session/inbox.ts");
    await deliverToThread(app, p.conversationId, text, { ...meta, uidesignProto: p.id }).catch((e: Error) => console.warn(`[omem] 原型的消息没发到会话：${e.message}`));
    return;
  }
  const { notify } = await import("../../../kernel/asks/notify.ts");
  await notify(app, { userId: p.createdBy, title: `原型「${truncate(p.title, 40)}」`, body: text, link: p.runId ? `#/runs/${p.runId}` : null });
}

// ---- confirming ---------------------------------------------------------------------------------

const CONFIRM = "uidesign-proto-confirm";

/** The cards to confirm a version: the person who started it, and the brief's designer when another person. */
async function confirmCards(app: App, p: UiProto, v: ProtoVersion): Promise<string[]> {
  const people = [...new Set([p.createdBy, ...(p.designer ? [p.designer] : [])])];
  const view: ViewComponent[] = [
    { type: "markdown", text: `**改了什么**\n${truncate(v.note, 1500)}` },
    { type: "list", title: "场景", items: v.scenes.map((s) => ({ title: s.title ? `${s.title}（${s.name}）` : s.name, text: s.opened === false ? `打不开：${s.note ?? ""}` : s.path, ...(s.url ? { url: s.url } : {}) })) },
    { type: "markdown", text: `**检查**\n${checksLine(v.checks)}` },
  ];
  return seqMap(people, async (userId) => (await createAsk(app, {
    runId: v.runId, conversationId: userId === p.createdBy ? p.conversationId : null, userId,
    question: `原型「${p.title}」第 ${v.seq} 版${v.failing ? "（有没过的检查）" : ""}：确认后它就是开发和走查的基准，之后再改要重新确认。`,
    options: [{ label: "确认这一版" }], allowText: false, ui: { view },
    context: { handler: CONFIRM, protoId: p.id, version: v.seq },
  })).id);
}

/** May this person confirm: whoever started it, the brief's designer, the owner. */
function mayConfirm(p: UiProto, userId: string) {
  return userId === OWNER || userId === p.createdBy || (!!p.designer && userId === p.designer);
}

type Confirmation = { proto: UiProto; version: ProtoVersion; package: { id: string; url: string } | null };
type SavedConfirmation = Confirmation & { md?: string };

/** Persist a version and its package in the caller’s transaction (the answer itself for a card). */
async function saveConfirmation(app: App, userId: string, id: string, version?: number): Promise<SavedConfirmation> {
  // Keep the previous version's last stage even if its review finishes during confirmation.
  await run(app.db, "update uidesign_protos set updated_at = updated_at where id = ?", id);
  const p = await readProtoHead(app, userId, id);
  if (!mayConfirm(p, userId)) throw new HttpError(403, "只有发起人或简报里的设计同学能确认原型的版本");
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  const seq = version ?? p.version;
  const v = await versionOf(app, id, seq);
  if (!v) throw new HttpError(404, p.version ? `没有第 ${seq} 版` : "还没有交过版本");
  if (seq !== p.version) throw new HttpError(409, `已经有更新的第 ${p.version} 版，确认最新的那一版`);
  if (v.confirmedAt) return { proto: p, version: v, package: null };
  const side = versionOptions(v);
  if (side.length) throw new HttpError(409, `这一版并排放着 ${side.length} 种做法（${side.join("、")}），不能当基准：先选一种（${p.briefId ? "设计同学在简报的卡片上选，或" : ""}让处理者只留一种），收敛后的那一版再确认`);
  const at = now();
  const confirmed = { ...v, confirmedBy: userId, confirmedAt: at };
  const md = await deliveryPackage(app, p, confirmed);
  const holder = v.runId ?? p.runId;
  let pkg: Confirmation["package"] = null;
  if (holder) {
    const { attachBytes } = await import("../../../kernel/agent/run/artifacts.ts");
    const art = await attachBytes(app, holder, Buffer.from(md, "utf8"), packageName(id, seq), { source: "check", by: "host", caption: `原型「${p.title}」第 ${seq} 版的交付包` });
    pkg = { id: art.id, url: art.url };
  }
  await run(app.db, "update uidesign_proto_versions set confirmed_by = ?, confirmed_at = ?, updated_at = ? where id = ?", userId, at, at, v.id);
  // Start this version's four steps in the same transaction as the confirmation and delivery package.
  const stages = [...p.pastStages, ...p.stages, { stage: "confirmed", by: userId, via: "person", at, version: seq, commit: v.commit }];
  const changed = await run(app.db, `update uidesign_protos set status = 'confirmed', confirmed_version = ?, stage = 'confirmed', stages = ?, updated_at = ?
    where id = ? and version = ? and status <> 'dropped' and (confirmed_version is null or confirmed_version < ?)`, seq, JSON.stringify(stages), at, id, seq, seq);
  if (!changed.changes) throw new HttpError(409, "原型已变化，请刷新后再确认");
  return { proto: await getProto(app, id), version: confirmed, package: pkg, md };
}

/** Close the other cards, update the timeline and notify only once the answer has committed. */
async function deliverConfirmation(app: App, saved: SavedConfirmation) {
  const { proto: fresh, version: confirmed, package: pkg, md } = saved;
  if (!md || !confirmed.confirmedBy) return;
  const { seq, confirmedBy: userId } = confirmed;
  const holder = confirmed.runId ?? fresh.runId;
  const { announceStage } = await import("./promote.ts");
  await announceStage(app, fresh, fresh.stages[0]);
  const who = userId === OWNER ? "本人" : await userName(app, userId);
  for (const ask of confirmed.askIds) await cancelAsk(app, ask, `${who}已经确认了这一版`);
  if (fresh.itemId) {
    const { addItemEvent, findItem } = await import("../../../context/items/store.ts");
    if (await findItem(app, fresh.itemId))
      await addItemEvent(app, fresh.itemId, "note", `原型「${fresh.title}」第 ${seq} 版由${who}确认，作为开发和走查的基准（分支 ${fresh.branch}，提交 ${confirmed.commit.slice(0, 10)}）。${pkg ? `交付包：[原型交付包](${pkg.url})` : ""}\n\n${md}`, "agent", [], holder ?? undefined);
  }
  await say(app, fresh, `原型「${fresh.title}」第 ${seq} 版已由${who}确认，之后再改要重新确认。${pkg ? `交付包：[原型交付包](${pkg.url})` : ""}`, { uidesignProto: fresh.id, version: seq, confirmed: true });
}

/** Confirm the latest version from the prototype page. A repeated confirmation does not republish it. */
export async function confirmProto(app: App, userId: string, id: string, version?: number): Promise<Confirmation> {
  const saved = await withinTx(app.db, () => saveConfirmation(app, userId, id, version));
  await deliverConfirmation(app, saved);
  return { proto: await getProto(app, id), version: saved.version, package: saved.package };
}

const packageName = (id: string, seq: number) => `原型交付包-${id}-v${seq}.md`;

/** The delivery package (Markdown): what the host knows, and what the prototyper wrote in its handoff. */
export async function deliveryPackage(app: App, p: UiProto, v: ProtoVersion): Promise<string> {
  // Only the latest handoff is on the prototype. A newer draft must not rewrite the confirmed package.
  const newer = p.handoff && (p.handoff.version > v.seq || (v.confirmedAt && p.handoff.at > v.confirmedAt));
  if (newer && v.confirmedAt && v.runId) {
    const { listArtifacts, artifactPath } = await import("../../../kernel/agent/run/artifacts.ts");
    const name = packageName(p.id, v.seq);
    const files = await listArtifacts(app, v.runId).catch((e) => {
      if (e instanceof HttpError && e.status === 404) return []; // A pulled version may have no local run.
      throw e;
    });
    const saved = files.find((a) => a.runId === v.runId && a.source === "check" && a.createdBy === "host" && a.entry === name);
    if (saved) {
      const text = await readFile(artifactPath(app, saved), "utf8").catch(() => null);
      if (text) return text;
    }
  }
  const h = newer ? null : p.handoff;
  const who = async (u: string | null) => (!u ? "" : u === OWNER ? "本人" : await userName(app, u));
  const lines = [
    `# 原型交付包：${p.title}`,
    `- 原型：${p.id}（第 ${v.seq} 版，${v.confirmedBy ? `${await who(v.confirmedBy)}于 ${v.confirmedAt} 确认` : "未确认"}）`,
    `- 仓库：${p.repoSpaceId}，分支 ${p.branch}，提交 ${v.commit}，基线 ${p.base ?? ""}`,
    `- 发起人：${await who(p.createdBy)}${p.designer ? `；设计同学：${await who(p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
    "",
    "## 原始需求",
    "",
    p.request,
    "",
    "## 做了什么",
    "",
    h?.done ?? `（没有这版的交付说明，以下是交版本时的备注）\n\n${v.note}`,
  ];
  if (h?.notDone) lines.push("", "## 没做的", "", h.notDone);
  lines.push("", "## 场景", "", ...v.scenes.map((s) => `- ${s.title ? `${s.title}（${s.name}）` : s.name}：${s.path}${s.url ? ` · ${s.url}` : ""}`));
  if (h?.apis?.length) {
    lines.push("", "## 原型假设的接口", "");
    for (const api of h.apis) {
      lines.push(`### ${[api.method?.toUpperCase(), api.path].filter(Boolean).join(" ")}${api.name ? `（${api.name}）` : ""}`, "");
      if (api.request) lines.push("请求：", "", "```", api.request, "```", "");
      if (api.response) lines.push("返回：", "", "```", api.response, "```", "");
      if (api.note) lines.push(api.note, "");
    }
  }
  if (h?.deviations?.length) lines.push("", "## 和原始需求不一致的决定", "", ...h.deviations.map((d) => `- ${d}`));
  if (h?.note) lines.push("", "## 其他", "", h.note);
  if (h && h.version !== v.seq) lines.push("", `（交付说明是在第 ${h.version} 版时交的，之后又改过。）`);
  lines.push("", "## 检查", "", checksLine(v.checks), "", "## 改动的文件", "", ...v.files.map((f) => `- ${f}`));
  return lines.join("\n");
}

/** `uidesign_proto_handoff`: what the prototyper writes for the delivery package. */
export async function handoffProto(app: App, runId: string, a: HandoffArgs): Promise<string> {
  return withinTx(app.db, async () => {
    const p = await protoOfRun(app, runId);
    if (!p.version) throw new HttpError(400, "还没有交过版本：先交一版，再交交付说明");
    if (p.confirmedVersion === p.version) throw new HttpError(409, `第 ${p.version} 版已经确认，不能再改这一版的交付说明`);
    const h: ProtoHandoff = { done: a.done, ...(a.not_done ? { notDone: a.not_done } : {}), ...(a.apis?.length ? { apis: a.apis } : {}), ...(a.deviations?.length ? { deviations: a.deviations } : {}), ...(a.note ? { note: a.note } : {}), version: p.version, at: now() };
    await touch(app, p.id, { handoff: JSON.stringify(h) });
    return `交付说明已记下（第 ${p.version} 版）。确认时宿主把它和场景、改动的文件一起整理成交付包${p.itemId ? `挂在事项 ${p.itemId} 上` : "存成运行产物"}。之后又改了的话，再交一次。`;
  });
}

/** Give a prototype up: its cards go, its preview stops, its workspace goes back to the pool. */
export async function dropProto(app: App, userId: string, id: string, reason?: string): Promise<UiProto> {
  const p = await getProto(app, id);
  if (!await readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  if (userId !== OWNER && userId !== p.createdBy) throw new HttpError(403, "只有发起人或本人能放弃原型");
  if (p.status === "dropped") return p;
  await touch(app, id, { status: "dropped" });
  const v = p.version ? await versionOf(app, id, p.version) : null;
  for (const ask of v?.askIds ?? []) await cancelAsk(app, ask, "原型已经放弃");
  if (p.runId) {
    const { cancelRun } = await import("../../../kernel/agent/run/runs.ts");
    const st = (await one<{ status: string }>(app.db, "select status from runs where id = ?", p.runId))?.status;
    if (st === "queued" || st === "running") await cancelRun(app, p.runId);
  }
  if (p.previewId) {
    const { previewRoute, stopPreview } = await import("../../../kernel/preview/previews.ts");
    const s = (await previewRoute(app, p.previewId)).state;
    if (s === "running" || s === "starting") await stopPreview(app, p.previewId, `原型已经放弃${reason ? `：${reason}` : ""}`);
  }
  if (p.holderRunId) {
    for (const wt of (((await getRunSafe(app, p.holderRunId))?.output.worktrees ?? []) as WorktreeRef[])) {
      if (wt.slot) releaseWorkspace(p.holderRunId, wt);
      else if (existsSync(wt.path)) {
        const root = (await getSpace(app, wt.space)).rootPath;
        if (root) git(root, ["worktree", "remove", "--force", wt.path]);
      }
    }
  }
  return getProto(app, id);
}

// ---- reading the progress ------------------------------------------------------------------------

/** `uidesign_proto_status`: where a prototype stands, for anyone who may read it. `keyLink`: whoever started it asks for a link people without an account can open. */
export async function protoStatusText(app: App, userId: string, id: string, opts: { keyLink?: boolean } = {}): Promise<string> {
  await readProtoHead(app, userId, id);
  // A delegation to production code that has passed review and was not noticed yet (loops/uidesign/protos/promote.ts).
  const current = await (await import("./promote.ts")).settleProtoPromotion(app, id);
  const p = await withSceneLinks(app, { ...current, versions: await protoVersions(app, id, 10) });
  const who = async (u: string) => (u === OWNER ? "本人" : await userName(app, u));
  const label: Record<ProtoStatus, string> = { drafting: "还在做第一版", review: "等确认", confirmed: `第 ${p.confirmedVersion} 版已确认`, dropped: "已放弃" };
  const { previewShare } = await import("../../../kernel/preview/preview-access.ts");
  const share = p.previewId ? await previewShare(app, p.previewId) : null;
  const origin = share?.url ?? null;
  const lines = [
    `原型「${p.title}」（${p.id}）：${label[p.status]}，当前第 ${p.version} 版。仓库 ${p.repoSpaceId}，分支 ${p.branch}；发起人 ${await who(p.createdBy)}${p.designer ? `，设计同学 ${await who(p.designer)}` : ""}${p.itemId ? `，事项 ${p.itemId}` : ""}。`,
    p.runId ? `处理者最近的运行：${p.runId}` : "",
    p.previewId ? (origin ? `预览：${origin}（登录 omem 后打开）` : `预览 ${p.previewId}：${share?.reason ?? "这台 omem 没有开预览端口"}，只能本人经 omem peer open 打开`) : "预览：还没有",
  ];
  const { stagesText } = await import("./promote.ts");
  const stages = await stagesText(app, p, userId);
  if (stages) lines.push(stages);
  if (opts.keyLink) {
    if (userId !== p.createdBy && userId !== OWNER) lines.push("钥匙链接只有发起人能要。");
    else if (!p.previewId || !origin) lines.push("没有可以给钥匙链接的预览（还没起预览，或没有开预览端口）。");
    else {
      const { createPreviewKey } = await import("../../../kernel/preview/preview-access.ts");
      const k = await createPreviewKey(app, p.previewId, userId, { label: `原型 ${p.id}` });
      lines.push(`钥匙链接（没有账号的人也能开，${k.expiresAt} 过期，生成者或本人可作废）：${origin}?k=${k.key}`);
    }
  }
  for (const v of p.versions) {
    lines.push(`## 第 ${v.seq} 版${v.confirmedAt ? `（${await who(v.confirmedBy!)}已确认）` : ""}${v.failing ? "（有没过的检查）" : ""}`);
    lines.push(`${truncate(v.note, 300)}\n检查：${checksLine(v.checks)}`);
    lines.push(v.scenes.map((s) => `- ${s.title ? `${s.title}（${s.name}）` : s.name}：${s.url ?? s.path}${s.opened === false ? "（打不开）" : ""}${s.shot ? ` 截图 ${s.shot.url}` : ""}`).join("\n"));
  }
  if (p.version > p.versions.length) lines.push(`（更早的 ${p.version - p.versions.length} 个版本没列出）`);
  return lines.filter(Boolean).join("\n\n");
}

// The answer's context is shared by its commit and its (possibly deferred) delivery.
const confirmations = new WeakMap<Record<string, unknown>, SavedConfirmation>();
registerAskHandler(CONFIRM, async (app, _ask, context) => {
  const saved = confirmations.get(context);
  if (saved) await deliverConfirmation(app, saved);
}, (_app, ask, _context, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有收到这张卡片的人能确认这一版");
}, undefined, async (app, ask, context) => {
  if (ask.choice !== 0) return undefined;
  const id = String(context.protoId), seq = Number(context.version);
  const p = await one<{ version: number }>(app.db, "select version from uidesign_protos where id = ?", id);
  if (!p || p.version !== seq) return undefined;
  confirmations.set(context, await saveConfirmation(app, ask.answeredBy ?? ask.userId, id, seq));
  return undefined;
});

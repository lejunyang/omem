/**
 * Prototypes made in a business repository (docs/v2/ui-design.md §6.1, §6.5): a branch `proto/<id>`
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
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { defaultBaseRef, git, resolveRef } from "../../../core/git.ts";
import { getSpace, type Space } from "../../../core/spaces.ts";
import { accessibleSpaces, OWNER, userName } from "../../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { can } from "../../../auth/permissions.ts";
import { cancelAsk, createAsk, registerAskHandler } from "../../../agents/asks.ts";
import { createRun, getRun, setRunOutput, type RunContext } from "../../../agents/runs.ts";
import type { PreviewRoute } from "../../../agents/previews.ts";
import type { PreviewShare } from "../../../agents/preview-access.ts";
import type { WorktreeRef } from "../../../agents/worktree-index.ts";
import { leasedTo, leaseWorkspace, releaseWorkspace, workDirOf } from "../../../agents/workspaces.ts";
import type { ViewComponent } from "../../../agents/ui-blocks.ts";
import { checkProbe } from "../check/page-rules.ts";
import { carryStatus, recordCheck } from "../checks.ts";
import { inProtoPaths, repoProtoGaps, repoProtoOf, sceneAddress, sceneValue, type RepoProto } from "./repo-proto.ts";
import { loadSpecNamed, SpecError, spaceSpecs, specNameFor, type SpecChoice } from "../spec.ts";
import { folderProbe } from "../spec-scope.ts";
import type { Finding, Probe, Spec } from "../types.ts";

export const PROTOTYPER = "uidesign-prototyper";
export type ProtoStatus = "drafting" | "review" | "confirmed" | "dropped";
export type ProtoCarrier = "repo" | "page" | "figma";

export type ProtoHandoff = {
  done: string;
  notDone?: string;
  apis?: { name?: string; method?: string; path: string; request?: string; response?: string; note?: string }[];
  deviations?: string[];
  note?: string;
  /** The version it was handed in at. */
  version: number;
  at: string;
};

/** How far a confirmed prototype has come toward production (loops/uidesign/protos/promote.ts); null before it is confirmed. */
export type ProtoStage = "confirmed" | "migrated" | "integrated" | "gated";
/** One step of that: who (a person, or `host`), when, and on what grounds. */
export type ProtoStageRecord = {
  stage: ProtoStage;
  by: string;
  via: "person" | "host";
  at: string;
  /** The confirmed version and its commit (confirmed), the delegation's round (migrated). */
  version?: number;
  commit?: string;
  runId?: string;
  /** A check command the host ran and its result. */
  check?: { command: string; ok: boolean; commit?: string; runId?: string };
  note?: string;
};
/** The delegation that turns the prototype into production code. */
export type ProtoPromote = {
  runId: string;
  by: string;
  at: string;
  version: number;
  branch?: string;
  /** The repository's check commands for it, the promote check (`repoProto.promote.check`) among them. */
  checkCommand?: string;
  promoteCheck?: string;
  skill?: string;
  /** The promote check's result once the delegation passed review: grounds for `gated`, which a person still confirms. */
  gateCheck?: { command: string; ok: boolean; commit?: string; runId?: string; at: string };
};

export type UiProto = {
  id: string;
  spaceId: string;
  repoSpaceId: string;
  title: string;
  request: string;
  createdBy: string;
  conversationId: string | null;
  itemId: string | null;
  briefId: string | null;
  designer: string | null;
  carrier: ProtoCarrier;
  branch: string;
  base: string | null;
  status: ProtoStatus;
  version: number;
  confirmedVersion: number | null;
  previewId: string | null;
  holderRunId: string | null;
  runId: string | null;
  sessionId: string | null;
  handoff: ProtoHandoff | null;
  createdAt: string;
  updatedAt: string;
  /** Completion: the furthest stage recorded, every step, and the delegation to production code. */
  stage: ProtoStage | null;
  stages: ProtoStageRecord[];
  promote: ProtoPromote | null;
};

/** A scene of a version: where it opens, whether it did, its screenshot and page check when taken. */
export type ProtoScene = {
  name: string;
  title?: string;
  path: string;
  /** Which of several ways made side by side this scene shows (a brief's option, by its label); none: the prototype is one way. */
  option?: string;
  /** What goes into the address to pick the scene when it is not the name (ways sharing one mock scene). */
  value?: string;
  /**
   * For people (the preview port, or the preview's own port with `preview.ports`, after logging in to
   * omem); null when this preview does not open by link here.
   */
  url: string | null;
  /** true / false: opened or not (with `note`); null: not checked (the preview was not up). */
  opened: boolean | null;
  status?: number;
  note?: string;
  shot?: { id: string; url: string } | null;
  /** The page check (open errors and warnings after statuses carried over from the last version) and the check it was kept as. */
  page?: { errors: number; warns: number; nodes: number; top: string[]; check?: string } | null;
  /** The page probe kept of this scene (probe-store.ts): the baseline of a comparison once the version is confirmed. */
  probe?: string | null;
};
export type ProtoChecks = {
  quick: { command: string; ok: boolean; code: number; ms: number; tail: string } | null;
  lint: { errors: number; warns: number; files: number; text: string } | { skipped: string };
  pages: { captured: number; errors: number; warns: number; note?: string };
  scenes: { total: number; opened: number; failed: number; unchecked: number };
};
export type ProtoVersion = {
  id: string;
  protoId: string;
  seq: number;
  commit: string;
  runId: string | null;
  note: string;
  scenes: ProtoScene[];
  checks: ProtoChecks;
  files: string[];
  failing: boolean;
  askIds: string[];
  confirmedBy: string | null;
  confirmedAt: string | null;
  createdAt: string;
};

type Row = {
  id: string; space_id: string; repo_space_id: string; title: string; request: string; created_by: string; conversation_id: string | null; item_id: string | null;
  brief_id: string | null; designer: string | null; carrier: ProtoCarrier; branch: string; base: string | null; status: ProtoStatus; version: number;
  confirmed_version: number | null; preview_id: string | null; holder_run_id: string | null; run_id: string | null; session_id: string | null; handoff: string | null;
  created_at: string; updated_at: string; stage?: ProtoStage | null; stages?: string | null; promote?: string | null;
};
type VersionRow = {
  id: string; proto_id: string; seq: number; commit_sha: string; run_id: string | null; note: string; scenes: string; checks: string; files: string; failing: number;
  ask_ids: string | null; confirmed_by: string | null; confirmed_at: string | null; created_at: string;
};

const toProto = (r: Row): UiProto => ({
  id: r.id, spaceId: r.space_id, repoSpaceId: r.repo_space_id, title: r.title, request: r.request, createdBy: r.created_by, conversationId: r.conversation_id,
  itemId: r.item_id, briefId: r.brief_id, designer: r.designer, carrier: r.carrier, branch: r.branch, base: r.base, status: r.status, version: r.version,
  confirmedVersion: r.confirmed_version, previewId: r.preview_id, holderRunId: r.holder_run_id, runId: r.run_id, sessionId: r.session_id,
  handoff: r.handoff ? (JSON.parse(r.handoff) as ProtoHandoff) : null, createdAt: r.created_at, updatedAt: r.updated_at,
  stage: r.stage ?? null, stages: r.stages ? (JSON.parse(r.stages) as ProtoStageRecord[]) : [], promote: r.promote ? (JSON.parse(r.promote) as ProtoPromote) : null,
});
const toVersion = (r: VersionRow): ProtoVersion => ({
  id: r.id, protoId: r.proto_id, seq: r.seq, commit: r.commit_sha, runId: r.run_id, note: r.note, scenes: JSON.parse(r.scenes) as ProtoScene[],
  checks: JSON.parse(r.checks) as ProtoChecks, files: JSON.parse(r.files) as string[], failing: !!r.failing, askIds: r.ask_ids ? (JSON.parse(r.ask_ids) as string[]) : [],
  confirmedBy: r.confirmed_by, confirmedAt: r.confirmed_at, createdAt: r.created_at,
});

export function getProto(app: App, id: string): UiProto {
  const r = one<Row>(app.db, "select * from uidesign_protos where id = ?", id);
  if (!r) throw new HttpError(404, `没有这个原型：${id}`);
  return toProto(r);
}
export function protoVersions(app: App, id: string): ProtoVersion[] {
  return all<VersionRow>(app.db, "select * from uidesign_proto_versions where proto_id = ? order by seq limit 500", id).map(toVersion);
}
function versionOf(app: App, id: string, seq: number): ProtoVersion | null {
  const r = one<VersionRow>(app.db, "select * from uidesign_proto_versions where proto_id = ? and seq = ?", id, seq);
  return r ? toVersion(r) : null;
}
type Patch = { runId?: string; holderRunId?: string; base?: string; previewId?: string; sessionId?: string; version?: number; status?: ProtoStatus; confirmedVersion?: number; handoff?: string };
/** Set what is given (a column given nothing keeps its value; `base` is only filled in once). */
const touch = (app: App, id: string, f: Patch) =>
  run(app.db, `update uidesign_protos set run_id = coalesce(?, run_id), holder_run_id = coalesce(?, holder_run_id), base = coalesce(base, ?), preview_id = coalesce(?, preview_id),
    session_id = coalesce(?, session_id), version = coalesce(?, version), status = coalesce(?, status), confirmed_version = coalesce(?, confirmed_version), handoff = coalesce(?, handoff),
    updated_at = ? where id = ?`, f.runId ?? null, f.holderRunId ?? null, f.base ?? null, f.previewId ?? null, f.sessionId ?? null, f.version ?? null, f.status ?? null,
    f.confirmedVersion ?? null, f.handoff ?? null, now(), id);

const readable = (app: App, userId: string, p: Pick<UiProto, "spaceId" | "repoSpaceId">) => {
  const spaces = accessibleSpaces(app, userId);
  return !spaces || spaces.includes(p.spaceId) || spaces.includes(p.repoSpaceId);
};
/** A prototype the person may read; one they may not is not there for them. */
export function readProto(app: App, userId: string, id: string): UiProto & { versions: ProtoVersion[] } {
  const p = getProto(app, id);
  if (!readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  return { ...p, versions: protoVersions(app, id) };
}

export function listProtos(app: App, userId: string, opts: { spaceId?: string; status?: ProtoStatus; limit?: number } = {}): UiProto[] {
  const spaces = accessibleSpaces(app, userId);
  if (opts.spaceId && spaces && !spaces.includes(opts.spaceId)) throw new HttpError(403, "不能看这个空间");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const status = opts.status ?? null;
  const inSpace = (s: string) => all<Row>(app.db,
    "select * from uidesign_protos where space_id = ? and (? is null or status = ?) order by updated_at desc limit ?", s, status, status, limit);
  const rows = opts.spaceId ? inSpace(opts.spaceId)
    : spaces ? spaces.flatMap(inSpace).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit)
    : all<Row>(app.db, "select * from uidesign_protos where (? is null or status = ?) order by updated_at desc limit ?", status, status, limit);
  return rows.map(toProto);
}

// ---- the screenshot and page check of a scene (B1b registers what takes them) -----------------

export type SceneShot = { data: Uint8Array; name?: string };
/** Open `url` (on this machine) as a page and read it: a screenshot, and the page as a tree with computed styles.
 * `path`: the scene's page in the app (what picks a spec among `uidesign.specs`). */
export type SceneCapture = (url: string, opts: { scene: string; protoId: string; version: number; viewport?: [number, number]; path?: string }) => Promise<{ shot?: SceneShot; probe?: Probe }>;
let capture: SceneCapture | null = null;
/** The headless page snapshot (B1b) registers here; without one, versions are kept without screenshots. */
export function setSceneCapture(fn: SceneCapture | null) {
  capture = fn;
}
/** What takes a scene's page now (loops/uidesign/compare-migrated.ts opens production pages with it too); null when nothing does. */
export function sceneCapture(): SceneCapture | null {
  return capture;
}
export const NO_CAPTURE = "这台机器上还没有页面快照，没有截图和页面检查";

let sceneWaitMs = 120_000;
/** Tests: how long a version waits for the dev server to come up before saying the scenes were not checked. */
export function setProtoWaitForTests(ms: number | null) {
  sceneWaitMs = ms ?? 120_000;
}
const QUICK_MS = 10 * 60_000;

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

/**
 * The ways a version shows side by side (its scenes' `option`, in the order they first appear); empty when
 * it is one way. Such a version is picked from, not confirmed: the prototyper then narrows it to the one picked.
 */
export function versionOptions(v: Pick<ProtoVersion, "scenes">): string[] {
  const out = [...new Set(v.scenes.map((s) => s.option).filter((o): o is string => !!o))];
  return out.length > 1 ? out : [];
}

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

/**
 * The conventions a prototype's versions are checked by: the repository's `uidesign.repoProto`, or for a
 * standalone page its own folder `protos/<id>/`, states by an address parameter, the workspace's preview command.
 */
export async function protoConventions(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">): Promise<RepoProto | null> {
  const repo = getSpace(app, p.repoSpaceId);
  if (p.carrier !== "page") return repoProtoOf(repo);
  const { previewCommands } = await import("../../../agents/previews.ts");
  const { pageConventions, playgroundOfProto } = await import("./playground.ts");
  return pageConventions(p.id, playgroundOfProto(app, p), previewCommands(repo.settings));
}

/**
 * The spec a prototype is checked with (its repository's specs, `uidesign.specs`): by the scene's page
 * and viewport when a scoped spec covers it; else by the first of the prototype's folders
 * (`repoProto.paths`, a standalone page's own folder) a scoped spec covers; else the default one.
 */
export async function protoSpecChoice(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">, page?: { path: string; width?: number }): Promise<SpecChoice | null> {
  if (page) {
    const c = specNameFor(app, p.repoSpaceId, { page: page.path, ...(page.width ? { width: page.width } : {}) });
    if (c?.scope) return c;
  }
  if (spaceSpecs(app, p.repoSpaceId).some((s) => !s.default)) {
    const cfg = await protoConventions(app, p).catch(() => null);
    for (const g of cfg?.paths ?? []) {
      const f = folderProbe(g);
      const c = f ? specNameFor(app, p.repoSpaceId, { file: f }) : null;
      if (c?.scope) return c;
    }
  }
  return specNameFor(app, p.repoSpaceId);
}

/** That spec read (null: none, or not in the library); throws SpecError when it does not read. */
export async function loadProtoSpec(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">, page?: { path: string; width?: number }): Promise<Spec | null> {
  const c = await protoSpecChoice(app, p, page);
  return c ? loadSpecNamed(app, c.name) : null;
}

/** May this person start a prototype in this repository, and work on one there. */
function mayProto(app: App, userId: string, repo: string) {
  return userId === OWNER || can(app, userId, "uidesign.proto", repo);
}

/**
 * Start a prototype: checked here (the repository's conventions, who may, a member's sandbox), then the
 * prototyper's first run is queued; its workspace and branch are made when it starts.
 */
export async function startProto(app: App, s: StartInput): Promise<{ proto: UiProto; runId: string }> {
  const { previewCommands } = await import("../../../agents/previews.ts");
  const carrier = s.carrier ?? "repo";
  let repo = getSpace(app, s.repoSpace);
  let home: string | null = null;
  if (carrier === "page") {
    // A standalone page: the prototype workspace the space (or its business space) names; no repoProto needed.
    const { playgroundFor, playgroundGaps } = await import("./playground.ts");
    const pg = playgroundFor(app, repo.id);
    if (!pg) throw new HttpError(400, `空间 ${repo.name}（${repo.id}）还没有原型工作区：在它（或所属业务空间）的设置里加 uidesign.playground，指向团队的原型工作区仓库空间`);
    const gaps = playgroundGaps(pg.repo, pg.cfg, pg.repo ? previewCommands(pg.repo.settings) : []);
    if (gaps.length) throw new HttpError(400, `原型工作区还不能出独立页面：\n- ${gaps.join("\n- ")}`);
    repo = pg.repo!;
    home = pg.home.id;
  } else {
    const gaps = repoProtoGaps(repo, previewCommands(repo.settings));
    if (gaps.length) throw new HttpError(400, `仓库空间 ${repo.name}（${repo.id}）还不能出原型：\n- ${gaps.join("\n- ")}\n仓库空间的设置里补上 uidesign.repoProto（原型约定）后再发起。${repo.kind === "repo" ? "" : "和现有代码没关系的页面可以用 carrier=page 做独立页面。"}`);
  }
  if (!mayProto(app, s.userId, repo.id)) throw new HttpError(403, `${userName(app, s.userId)}在 ${repo.name} 没有“发起原型”的权限（uidesign.proto），请本人在成员设置里按仓库打开`);
  if (s.userId !== OWNER) {
    const { sandboxSupport } = await import("../../../agents/sandbox.ts");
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
    const b = readBrief(app, s.userId, s.brief.trim());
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
  run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,null,'drafting',0,null,null,null,null,null,null,?,?)`,
    id, space, repo.id, s.title, request, s.userId, s.conversationId ?? null, itemId, briefId, designer, carrier, `proto/${id}`, at, at);
  const r = queueTurn(app, getProto(app, id), null, s.fromBranch);
  return { proto: getProto(app, id), runId: r };
}

/** A later request for the same prototype: the same agent session, workspace and dev server. */
export function continueProto(app: App, userId: string, id: string, text: string): { proto: UiProto; runId: string } {
  const p = getProto(app, id);
  if (!readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  if (userId !== p.createdBy && userId !== p.designer && !mayProto(app, userId, p.repoSpaceId)) throw new HttpError(403, "只有发起人、简报里的设计同学或有“发起原型”权限的人能让处理者接着改");
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  const busy = p.runId ? one<{ status: string }>(app.db, "select status from runs where id = ?", p.runId)?.status : null;
  if (busy === "queued" || busy === "running") throw new HttpError(409, `处理者还在做上一个要求（运行 ${p.runId}），做完再提`);
  return { proto: getProto(app, id), runId: queueTurn(app, p, text.trim()) };
}

function queueTurn(app: App, p: UiProto, ask: string | null, fromBranch?: string): string {
  const r = createRun(app, {
    kind: "agent", spaceId: p.repoSpaceId, userId: p.createdBy, title: `原型：${truncate(p.title, 60)}${ask ? "（接着改）" : ""}`,
    input: { spec: PROTOTYPER, task: ask ?? p.request, uidesignProto: { id: p.id, ...(ask ? { ask } : {}), ...(fromBranch ? { fromBranch } : {}) }, spaces: [...new Set([p.spaceId, p.repoSpaceId])] },
  });
  touch(app, p.id, { runId: r.id });
  return r.id;
}

const branchTip = (root: string, branch: string) => git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).stdout.trim() || null;

/**
 * The prototype's workspace: the holder's lease when it still has it, else a slot leased now (by this
 * run, which becomes the holder) with the prototype's branch checked out: made from `fromBranch` (or
 * the repository's main line) the first time.
 */
function ensureWorkspace(app: App, p: UiProto, runId: string, repo: Space, fromBranch: string | undefined, log: (t: string) => void): WorktreeRef {
  if (p.holderRunId) {
    const wt = ((getRunSafe(app, p.holderRunId)?.output.worktrees ?? []) as WorktreeRef[]).find((w) => w.space === repo.id);
    if (wt && existsSync(wt.path) && (!wt.slot || leasedTo(app, wt.slot) === p.holderRunId)) return wt;
  }
  const root = repo.rootPath!;
  const path = join(app.runsDir, runId, "work", repo.id);
  const slot = leaseWorkspace(app, repo, runId, path, log);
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
    const made = git(root, ["worktree", "add", "-q", "--detach", path, tip ?? base!]);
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
  touch(app, p.id, { holderRunId: runId, base: base ?? tip! });
  setRunOutput(app, runId, { worktrees: [wt] });
  log(`原型的工作区：${workDirOf(wt)}（分支 ${p.branch}）`);
  return wt;
}

function getRunSafe(app: App, id: string) {
  try {
    return getRun(app, id);
  } catch {
    return null;
  }
}

/** The prototype's preview, under its own id so its link stays the same; a word on what happened. */
async function ensurePreview(app: App, p: UiProto, holder: string, cfg: RepoProto): Promise<{ id: string | null; note: string }> {
  const { previewRoute, startPreview, previewBasePath } = await import("../../../agents/previews.ts");
  const id = p.previewId ?? `pv${randomBytes(6).toString("hex")}`;
  const state = previewRoute(app, id).state;
  if (state === "running" || state === "starting") return { id, note: `预览在跑（${previewBasePath(id)}），改完的文件开发服务会热更新。` };
  try {
    startPreview(app, { run: holder, space: p.repoSpaceId, name: cfg.command }, id);
    touch(app, p.id, { previewId: id });
    return { id, note: `已用预览命令“${cfg.command}”起开发服务（预览 ${id}），交版本时宿主会按场景打开检查。` };
  } catch (e) {
    return { id: p.previewId, note: `预览没起来：${(e as Error).message}。交版本时场景没法检查，先在工作区里自己跑起来看。` };
  }
}

/** One turn of the prototyper (an `agent` run marked `uidesign.proto`, agents/jobs.ts). */
export async function runProtoTurn(ctx: RunContext) {
  const { app } = ctx;
  const mark = ctx.run.input.uidesignProto as { id: string; ask?: string; fromBranch?: string };
  let p = getProto(app, mark.id);
  if (p.status === "dropped") throw new Error("这个原型已经放弃了");
  touch(app, p.id, { runId: ctx.run.id });
  const repo = getSpace(app, p.repoSpaceId);
  const cfg = await protoConventions(app, p);
  if (!cfg?.command) throw new Error(p.carrier === "page" ? `原型工作区 ${repo.id} 没有预览命令了` : `仓库空间 ${repo.id} 的原型约定（uidesign.repoProto）不见了`);
  const log = (text: string) => ctx.event("status", { text });
  const wt = ensureWorkspace(app, p, ctx.run.id, repo, mark.fromBranch, log);
  p = getProto(app, p.id);
  if (p.holderRunId !== ctx.run.id) ctx.output({ worktrees: [wt] });
  const preview = await ensurePreview(app, p, p.holderRunId!, cfg);
  log(preview.note);
  const { readAgentSpec } = await import("../../../agents/specs.ts");
  const { runRole } = await import("../../../agents/runner.ts");
  const { replyOf } = await import("../../../agents/types.ts");
  const spec = readAgentSpec(app, PROTOTYPER);
  const before = p.version;
  // A later request in a new session (none kept, or it could not be continued) brings the prototype's own task along.
  const fresh = () => mark.ask ? `${firstTask(app, p, repo, cfg, wt, preview.note)}\n\n---\n\n${continueTask(p, mark.ask)}` : firstTask(app, p, repo, cfg, wt, preview.note);
  const go = (resume?: string, task = resume ? continueTask(p, mark.ask ?? p.request) : fresh()) => runRole(app, {
    role: "assistant", spec, spaceId: repo.id, spaces: [...new Set([p.spaceId, repo.id])], task, runId: ctx.run.id,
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
  if (r.sessionId) touch(app, p.id, { sessionId: r.sessionId });
  const answer = replyOf(r).trim() || "（没有输出）";
  // A turn that ended without a new version: what it said goes where the prototype is followed.
  const after = getProto(app, p.id);
  if (after.version === before) await say(app, after, `原型「${after.title}」这一轮没有交新版本。处理者说：\n\n${truncate(answer, 3000)}`);
  return { answer, ...(r.sessionId ? { sessionId: r.sessionId } : {}), ai: r.ai };
}

function firstTask(app: App, p: UiProto, repo: Space, cfg: RepoProto, wt: WorktreeRef, previewNote: string) {
  const who = p.createdBy === OWNER ? "本人" : userName(app, p.createdBy);
  if (p.carrier === "page") return pageTask(app, p, repo, cfg, wt, previewNote, who);
  return [
    `# 原型：${p.title}`,
    p.request,
    `发起人：${who}${p.designer && p.designer !== p.createdBy ? `；简报里的设计同学：${p.designer === OWNER ? "本人" : userName(app, p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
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
    "## 交版本\n\n一版做完调 `uidesign_proto_snapshot`（note 写这一版改了什么、还差什么；scenes 列每个场景的名字和页面路径）。宿主会核对改动范围、跑快速检查、逐个场景打开、做源码检查，结果回给你；有没过的检查自己决定改不改（技能里写了最多改几轮）。最后一版交之前用 `uidesign_proto_handoff` 交一次交付说明。",
  ].filter(Boolean).join("\n\n");
}

/** The first task of a standalone page (loops/uidesign/protos/playground.ts): its own folder, data written in, states by an address parameter. */
function pageTask(app: App, p: UiProto, repo: Space, cfg: RepoProto, wt: WorktreeRef, previewNote: string, who: string) {
  const dir = `protos/${p.id}/`;
  const param = (cfg.sceneParam ?? "state={scene}").split("=")[0];
  return [
    `# 原型（独立页面）：${p.title}`,
    p.request,
    `发起人：${who}${p.designer && p.designer !== p.createdBy ? `；简报里的设计同学：${p.designer === OWNER ? "本人" : userName(app, p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
    "## 原型工作区",
    [
      `- 工作目录：${workDirOf(wt)}（原型工作区 ${repo.name}，分支 ${p.branch}，从 ${(p.base ?? "").slice(0, 10)} 开出）。不要提交、不要推送：交版本时宿主提交`,
      `- 这个原型是 ${dir} 下的一个页面。只能改这个目录，别处的文件（模板、依赖、别的原型）一个也不要动，改了这一版不收。先看工作区的 README 和模板（组件库、路由、页面模式的样板），照模板建`,
      "- 数据和状态流转直接写在页面里，不接 Mock、不连接口；数据写成看得出是示例的",
      `- 每个状态一个地址参数：${param}=<状态名>（如 ?${param}=empty），页面读这个参数切到对应的数据和状态。交版本时 scenes 的 name 就是状态名，path 是页面路径（如 /${dir}）`,
      cfg.quickCheck ? `- 每版宿主都跑快速检查：${cfg.quickCheck}` : "",
    ].filter(Boolean).join("\n"),
    `## 预览\n\n${previewNote}`,
    "## 交版本\n\n一版做完调 `uidesign_proto_snapshot`（note 写这一版改了什么、还差什么；scenes 列每个状态的名字和页面路径）。宿主会核对改动范围、跑快速检查、逐个状态打开、做源码检查，结果回给你。最后一版交之前用 `uidesign_proto_handoff` 交一次交付说明（页面里写死的数据对应的接口，写进 apis）。做法见技能 uidesign-prototype 的“独立页面”一节。",
  ].join("\n\n");
}

function continueTask(p: UiProto, ask: string) {
  return `# 原型「${p.title}」的新要求\n\n${ask}\n\n（现在是第 ${p.version} 版${p.status === "confirmed" ? `，第 ${p.confirmedVersion} 版已经确认过；交新一版后要重新确认` : ""}。改完照旧用 uidesign_proto_snapshot 交新一版。）`;
}

// ---- a version ----------------------------------------------------------------------------------

export { handoffArgs, snapshotArgs, type HandoffArgs, type SnapshotArgs } from "./proto-args.ts";
import type { HandoffArgs, SnapshotArgs } from "./proto-args.ts";

/** The prototype whose turn this run is (only its prototyper hands versions in). */
export function protoOfRun(app: App, runId: string): UiProto {
  const r = one<Row>(app.db, "select * from uidesign_protos where run_id = ?", runId);
  if (!r) throw new HttpError(400, "只有原型处理者在原型的运行里能交版本");
  const p = toProto(r);
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  return p;
}

function protoWorktree(app: App, p: UiProto): WorktreeRef {
  const wt = p.holderRunId ? ((getRunSafe(app, p.holderRunId)?.output.worktrees ?? []) as WorktreeRef[]).find((w) => w.space === p.repoSpaceId) : undefined;
  if (!wt || !existsSync(wt.path)) throw new HttpError(409, "原型的工作区已经不在了");
  return wt;
}

/** Files changed on the prototype's branch since its base, the working tree included (untracked files too). */
function changedFiles(dir: string, base: string): string[] {
  const tracked = git(dir, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", base]).stdout.split("\0");
  const untracked = git(dir, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0");
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

/** GET a page from the dev server on this machine: its status, or why not. */
function fetchLocal(host: string, port: number, path: string): Promise<{ status?: number; error?: string }> {
  const h = host === "0.0.0.0" || host === "*" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return new Promise((ok) => {
    const req = request({ host: h, port, path, method: "GET", headers: { accept: "text/html", host: `localhost:${port}` }, timeout: 15_000 }, (res) => {
      ok({ status: res.statusCode });
      res.resume();
    });
    req.on("timeout", () => req.destroy(new Error("15 秒没有响应")));
    req.on("error", (e) => ok({ error: e.message }));
    req.end();
  });
}

const errorsOf = (fs: Finding[]) => fs.filter((f) => f.level === "error").length;

/**
 * Hand in a version (`uidesign_proto_snapshot`): the changes must stay in the prototype's folders (else
 * nothing is kept and the files are named); then committed, checked, stored, said in the prototype's
 * conversation, with a card to confirm it. Failed checks are said as they are: the version is kept,
 * marked as having failed checks, and the prototyper decides whether to change it.
 */
export async function snapshotProto(app: App, runId: string, a: SnapshotArgs): Promise<string> {
  const p = protoOfRun(app, runId);
  const repo = getSpace(app, p.repoSpaceId);
  const cfg = await protoConventions(app, p);
  if (!cfg?.paths?.length) throw new HttpError(409, `仓库空间 ${repo.id} 的原型约定（uidesign.repoProto.paths）不见了`);
  const wt = protoWorktree(app, p);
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
    const offered = waitingOptions(app, p.briefId);
    const unknown = offered ? named.filter((o) => !offered.includes(o)) : [];
    if (unknown.length) throw new HttpError(400, `场景的 option 要原样写简报里做法的名字（${offered!.join("、")}），这几个对不上：${unknown.join("、")}`);
  }
  // Commit what is there (the prototyper does not commit), then keep the branch at it.
  git(dir, ["add", "-A"]);
  const previous = p.version ? versionOf(app, p.id, p.version) : null;
  const staged = git(dir, ["diff", "--cached", "--quiet"]);
  if (!staged.ok) {
    const { identity } = await import("../../../agents/code-branch.ts");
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
    const { repositoryCommand } = await import("../../../agents/code.ts");
    const c = await repositoryCommand(app, getRun(app, runId), wt, cfg.quickCheck, AbortSignal.timeout(QUICK_MS), QUICK_MS);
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
  run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,null,null,null,?,?)`, vid, p.id, seq, commit, runId, a.note, JSON.stringify(scenes), JSON.stringify(checks), JSON.stringify(files), failing ? 1 : 0, at0, at0);
  // A new version takes the place of the one before: its cards go, and a confirmed prototype is open again.
  if (previous) for (const ask of previous.askIds) cancelAsk(app, ask, `第 ${seq} 版已经交了`);
  touch(app, p.id, { version: seq, status: "review" });
  const fresh = getProto(app, p.id);
  const version = versionOf(app, p.id, seq)!;
  // Several ways side by side are picked from, not confirmed: the version that keeps the one picked is.
  const side = versionOptions(version);
  const asks = side.length ? [] : confirmCards(app, fresh, version);
  run(app.db, "update uidesign_proto_versions set ask_ids = ?, updated_at = ? where id = ?", JSON.stringify(asks), now(), vid);
  // Comments (comments.ts): what the prototyper marked done is recorded at this version, the rest of its batch is open again.
  const comments = await import("../comments.ts");
  const batch = comments.settleCommentBatch(app, p.id, runId, seq);
  await say(app, fresh, [versionMessage(app, fresh, version), batch, comments.COMMENT_HINT].filter(Boolean).join("\n\n"), { uidesignProto: fresh.id, version: seq });
  comments.noteVersionMessage(app, fresh, seq);
  if (side.length && fresh.briefId) {
    // The designer's card of the brief now carries each way's link and screenshot (briefs.ts).
    const { protoOptionsReady } = await import("../briefs.ts");
    await protoOptionsReady(app, fresh, version).catch((e: Error) => console.warn(`[omem] 原型的几种做法没能挂到简报上：${e.message}`));
  }
  return [versionText(fresh, version), batch].filter(Boolean).join("\n\n");
}

async function checkScenes(app: App, p: UiProto, cfg: RepoProto, list: SnapshotArgs["scenes"], seq: number, runId: string): Promise<ProtoScene[]> {
  const { previewRoute } = await import("../../../agents/previews.ts");
  const { previewShare } = await import("../../../agents/preview-access.ts");
  // Where people open it: by path on the preview port, or on its own port (agents/preview-access.ts).
  const share = p.previewId ? previewShare(app, p.previewId) : null;
  let route: PreviewRoute = p.previewId ? previewRoute(app, p.previewId) : { state: "unknown" };
  // The dev server may still be coming up (or installing dependencies): wait a while.
  const until = Date.now() + sceneWaitMs;
  while (p.previewId && route.state === "starting" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    route = previewRoute(app, p.previewId);
  }
  // Each scene's spec by its page and the viewport it was taken at (a repository with a mobile spec for some pages).
  const specFor = async (path: string, width?: number): Promise<{ spec: Spec | null; note: string }> => {
    try {
      const spec = await loadProtoSpec(app, p, { path, ...(width ? { width } : {}) });
      return { spec, note: spec ? "" : "这个空间还没有设计规范，没有页面检查" };
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      return { spec: null, note: `设计规范读不了，没有页面检查：${e.message}` };
    }
  };
  const out: ProtoScene[] = [];
  for (const s of list) {
    const scene: ProtoScene = { name: s.name, ...(s.title ? { title: s.title } : {}), path: s.path, ...(s.option ? { option: s.option } : {}), ...(s.value && s.value !== s.name ? { value: s.value } : {}), url: null, opened: null };
    scene.url = sceneLink(share, s.path, sceneValue(s), cfg.sceneParam);
    if (route.state !== "running") {
      scene.note = route.state === "starting" ? "预览还没起来，没有检查" : "预览没在跑，没有检查";
      out.push(scene);
      continue;
    }
    const address = sceneAddress(route.base, s.path, sceneValue(s), cfg.sceneParam);
    const got = await fetchLocal(route.hosts[0] ?? "127.0.0.1", route.port, address);
    scene.opened = !!got.status && got.status < 400;
    if (got.status) scene.status = got.status;
    if (!scene.opened) scene.note = got.error ? `打不开：${got.error}` : `打开返回 ${got.status}`;
    if (scene.opened && capture) {
      const host = route.hosts[0] === "::" ? "[::1]" : route.hosts[0]?.includes(":") ? `[${route.hosts[0]}]` : route.hosts[0] === "0.0.0.0" || !route.hosts[0] ? "127.0.0.1" : route.hosts[0];
      try {
        const c = await capture(`http://${host}:${route.port}${address}`, { scene: s.name, protoId: p.id, version: seq, path: s.path });
        if (c.shot) {
          const { attachBytes } = await import("../../../agents/artifacts.ts");
          const art = await attachBytes(app, runId, c.shot.data, c.shot.name ?? `${p.id}-v${seq}-${s.name}.png`, { source: "check", by: "host", caption: `原型「${p.title}」第 ${seq} 版 · ${s.title ?? s.name}` });
          scene.shot = { id: art.id, url: art.url };
        }
        if (c.probe) {
          // Kept: once the version is confirmed it is the baseline of a comparison (compare-check.ts).
          const probe = { ...c.probe, scene: s.name };
          const { saveProbe } = await import("../probe/store.ts");
          scene.probe = saveProbe(app, runId, probe, p.repoSpaceId);
          const { spec, note: specNote } = await specFor(s.path, probe.viewport?.[0]);
          if (spec) scene.page = scenePageCheck(app, p, s.name, probe, scene.probe, spec, runId);
          else if (specNote) scene.note = specNote;
        }
      } catch (e) {
        scene.note = `截图或页面快照失败：${(e as Error).message}`;
      }
    }
    out.push(scene);
  }
  return out;
}

/**
 * A scene's page check, kept as a check of “this prototype, this scene” (checks.ts): what was ignored
 * on the last version stays ignored, and only what is still open counts against the version.
 */
function scenePageCheck(app: App, p: UiProto, scene: string, probe: Probe, probeId: string, spec: Spec, runId: string): NonNullable<ProtoScene["page"]> {
  const r = checkProbe(probe, spec);
  const target = `proto:${p.id}#scene=${scene}`;
  const findings = carryStatus(app, target, "page", r.findings);
  const open = findings.filter((f) => f.status === "open");
  const more = Object.values(r.more).reduce((n, x) => n + x, 0);
  const c = recordCheck(app, {
    spaceId: p.repoSpaceId, runId, by: p.createdBy, kind: "page", target, scene, spec: spec.name, probeId, findings,
    outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean",
    summary: { nodes: r.nodes, ...(more ? { note: `另有 ${more} 处同类问题没有逐条列出` } : {}) },
  });
  return { errors: errorsOf(open), warns: open.length - errorsOf(open), nodes: r.nodes, check: c.id,
    top: open.filter((f) => f.level === "error").slice(0, 5).map((f) => `${f.rule}${f.node ? ` ${f.node}` : ""}${f.actual ? `：${f.actual}` : ""}${f.fix ? ` → ${f.fix}` : ""}`) };
}

function checksLine(c: ProtoChecks): string {
  const quick = !c.quick ? "没有配快速检查" : c.quick.ok ? `快速检查通过（${c.quick.command}）` : `快速检查没过（${c.quick.command}，退出码 ${c.quick.code}）`;
  const lint = "skipped" in c.lint ? `源码检查：${truncate(c.lint.skipped, 80)}` : `源码检查 ${c.lint.errors} 个错误、${c.lint.warns} 个提醒`;
  const scenes = `场景 ${c.scenes.total} 个：打开 ${c.scenes.opened}${c.scenes.failed ? `，打不开 ${c.scenes.failed}` : ""}${c.scenes.unchecked ? `，没检查 ${c.scenes.unchecked}` : ""}`;
  const pages = c.pages.note ? c.pages.note : `页面检查 ${c.pages.errors} 个错误、${c.pages.warns} 个提醒（截了 ${c.pages.captured} 个场景）`;
  return [quick, lint, scenes, pages].join("；");
}

/** What the prototyper reads back: everything that failed, as it is. */
function versionText(p: UiProto, v: ProtoVersion): string {
  const c = v.checks;
  const lines = [`已存为第 ${v.seq} 版（提交 ${v.commit.slice(0, 10)}，分支 ${p.branch}）${v.failing ? "，有没过的检查" : ""}。`, checksLine(c)];
  if (c.quick && !c.quick.ok) lines.push(`## 快速检查的输出（末尾）\n\n${c.quick.tail}`);
  if (!("skipped" in c.lint) && (c.lint.errors || c.lint.warns)) lines.push(`## 源码检查\n\n${c.lint.text}`);
  const bad = v.scenes.filter((s) => s.opened === false || s.page?.errors);
  if (bad.length) lines.push(`## 场景\n\n${bad.map((s) => `- ${s.name}（${s.path}）：${s.note ?? ""}${s.page?.errors ? ` 页面检查 ${s.page.errors} 个错误${s.page.check ? `（检查 ${s.page.check}，uidesign_findings 能读、改状态）` : ""}：${s.page.top.join("；")}` : ""}`).join("\n")}`);
  const side = versionOptions(v);
  lines.push(v.failing
    ? "有没过的检查：改不改由你决定（技能里的约定是自己最多改三轮）；改了就再交一版，确实要留的在下一版的 note 里写清理由。"
    : side.length
      ? `检查都过了。这一版并排放着 ${side.length} 种做法（${side.join("、")}），已经发出去等人选；选定后会再让你收敛成那一种，现在不用交交付说明，这一轮到此结束。`
      : "检查都过了。这一版已经发给发起人确认；确认之前记得用 uidesign_proto_handoff 交一次交付说明（做了什么、没做什么、假设的接口、和需求不一致的地方）。");
  return lines.join("\n\n");
}

/** The message in the prototype's conversation (web and Feishu): title, version, scenes and links, checks. */
/**
 * Where people open a scene of the prototype's preview: by path on the preview port, or on the preview's
 * own port (`preview.ports`) from `/`; null when it does not open by link (agents/preview-access.ts).
 */
export function sceneLink(share: PreviewShare | null, path: string, scene: string, sceneParam: string | undefined): string | null {
  return share?.url && share.origin && share.base ? `${share.origin}${sceneAddress(share.base, path, scene, sceneParam)}` : null;
}

/**
 * A prototype's versions with their scenes' links as they are now, for whoever reads it: the links kept
 * with a version are those of the day it was handed in (no preview port then, another address since). A
 * preview made before the previews' own ports were switched on gets its port here (previews.ts adoptDirectPort).
 */
export async function withSceneLinks<P extends UiProto & { versions: ProtoVersion[] }>(app: App, p: P, reqHost?: string): Promise<P> {
  if (!p.previewId || p.status === "dropped") return p;
  const { adoptDirectPort } = await import("../../../agents/previews.ts");
  const { previewShare } = await import("../../../agents/preview-access.ts");
  adoptDirectPort(app, p.previewId);
  const share = previewShare(app, p.previewId, reqHost);
  const cfg = await protoConventions(app, p).catch(() => null);
  return { ...p, versions: p.versions.map((v) => ({ ...v, scenes: v.scenes.map((s) => ({ ...s, url: sceneLink(share, s.path, sceneValue(s), cfg?.sceneParam) })) })) };
}

/** The line under a version's scenes: who can open the links, or why there are none. */
export function sceneLinkHint(app: App, linked: boolean): string {
  if (linked) return "场景链接要登录 omem、能看这个仓库空间才打得开；没有账号的人请发起人用 uidesign_proto_status 要一个钥匙链接。";
  if (app.config.preview?.ports) return "这个预览没有分到直通端口（看预览的状态），场景链接只能本人经 omem peer open 打开。";
  if (app.config.preview?.port) return "预览命令没有用 OMEM_PREVIEW_BASE 设基础路径，场景链接只能本人经 omem peer open 打开；开发服务认不了基础路径时，在设置里开直通端口（preview.ports）。";
  return "这台 omem 没有开预览端口（preview.port），场景链接只能本人经 omem peer open 打开。";
}

function versionMessage(app: App, p: UiProto, v: ProtoVersion): string {
  const scene = (s: ProtoScene) => {
    const label = s.title ? `${s.title}（${s.name}）` : s.name;
    const state = s.opened === false ? "：打不开" : s.page?.errors ? `：页面检查 ${s.page.errors} 个错误` : "";
    return `- ${s.url ? `[${label}](${s.url})` : `${label} · ${s.path}`}${state}`;
  };
  const side = versionOptions(v);
  // Side by side: each way's scenes together, and one screenshot of each way.
  const shown = side.length ? side.map((o) => v.scenes.find((s) => s.option === o && s.shot)).filter((s): s is ProtoScene => !!s).slice(0, 4) : v.scenes.filter((s) => s.shot).slice(0, 3);
  const shots = shown.map((s) => `![${side.length ? `${s.option} · ` : ""}${s.title ?? s.name}](${s.shot!.url})`);
  return [
    `**原型「${p.title}」第 ${v.seq} 版**${v.failing ? "（有没过的检查）" : ""}`,
    v.note,
    side.length ? side.map((o) => `**做法：${o}**\n${v.scenes.filter((s) => s.option === o).map(scene).join("\n")}`).join("\n\n") : `场景：\n${v.scenes.map(scene).join("\n")}`,
    `检查：${checksLine(v.checks)}`,
    sceneLinkHint(app, v.scenes.some((s) => s.url)),
    ...shots,
    side.length
      ? `这一版并排放着 ${side.length} 种做法，先选一种：${p.briefId ? "设计同学在简报的卡片上选" : "对助手说留哪一种"}。选定后处理者把原型收敛成那一种，那一版再确认。`
      : `确认这一版：在卡片上点“确认这一版”（发起人${p.designer && p.designer !== p.createdBy ? "或简报里的设计同学" : ""}）。`,
  ].filter(Boolean).join("\n\n");
}

/** Said where the prototype is followed: its conversation, else a notice to whoever started it. */
export async function say(app: App, p: UiProto, text: string, meta: Record<string, unknown> = {}) {
  const { findThread } = await import("../../../agents/threads.ts");
  if (p.conversationId && findThread(app, p.conversationId)) {
    // Kept in the conversation (the web), and sent on to its channel (Feishu) when it has one.
    const { deliverToThread } = await import("../../../agents/inbox.ts");
    await deliverToThread(app, p.conversationId, text, { ...meta, uidesignProto: p.id }).catch((e: Error) => console.warn(`[omem] 原型的消息没发到会话：${e.message}`));
    return;
  }
  const { notify } = await import("../../../core/notify.ts");
  notify(app, { userId: p.createdBy, title: `原型「${truncate(p.title, 40)}」`, body: text, link: p.runId ? `#/runs/${p.runId}` : null });
}

// ---- confirming ---------------------------------------------------------------------------------

const CONFIRM = "uidesign-proto-confirm";

/** The cards to confirm a version: the person who started it, and the brief's designer when another person. */
function confirmCards(app: App, p: UiProto, v: ProtoVersion): string[] {
  const people = [...new Set([p.createdBy, ...(p.designer ? [p.designer] : [])])];
  const view: ViewComponent[] = [
    { type: "markdown", text: `**改了什么**\n${truncate(v.note, 1500)}` },
    { type: "list", title: "场景", items: v.scenes.map((s) => ({ title: s.title ? `${s.title}（${s.name}）` : s.name, text: s.opened === false ? `打不开：${s.note ?? ""}` : s.path, ...(s.url ? { url: s.url } : {}) })) },
    { type: "markdown", text: `**检查**\n${checksLine(v.checks)}` },
  ];
  return people.map((userId) => createAsk(app, {
    runId: v.runId, conversationId: userId === p.createdBy ? p.conversationId : null, userId,
    question: `原型「${p.title}」第 ${v.seq} 版${v.failing ? "（有没过的检查）" : ""}：确认后它就是开发和走查的基准，之后再改要重新确认。`,
    options: [{ label: "确认这一版" }], allowText: false, ui: { view },
    context: { handler: CONFIRM, protoId: p.id, version: v.seq },
  }).id);
}

/** May this person confirm: whoever started it, the brief's designer, the owner. */
function mayConfirm(p: UiProto, userId: string) {
  return userId === OWNER || userId === p.createdBy || (!!p.designer && userId === p.designer);
}

/**
 * Confirm a version (the current one unless named): it becomes the baseline, the prototype `confirmed`,
 * and the delivery package goes onto the item, or the run's artifacts when there is no item.
 */
export async function confirmProto(app: App, userId: string, id: string, version?: number): Promise<{ proto: UiProto; version: ProtoVersion; package: { id: string; url: string } | null }> {
  const p = getProto(app, id);
  if (!readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  if (!mayConfirm(p, userId)) throw new HttpError(403, "只有发起人或简报里的设计同学能确认原型的版本");
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  const seq = version ?? p.version;
  const v = versionOf(app, id, seq);
  if (!v) throw new HttpError(404, p.version ? `没有第 ${seq} 版` : "还没有交过版本");
  if (seq !== p.version) throw new HttpError(409, `已经有更新的第 ${p.version} 版，确认最新的那一版`);
  if (v.confirmedAt) return { proto: p, version: v, package: null };
  const side = versionOptions(v);
  if (side.length) throw new HttpError(409, `这一版并排放着 ${side.length} 种做法（${side.join("、")}），不能当基准：先选一种（${p.briefId ? "设计同学在简报的卡片上选，或" : ""}让处理者只留一种），收敛后的那一版再确认`);
  const at = now();
  run(app.db, "update uidesign_proto_versions set confirmed_by = ?, confirmed_at = ?, updated_at = ? where id = ?", userId, at, at, v.id);
  touch(app, id, { status: "confirmed", confirmedVersion: seq });
  for (const ask of v.askIds) cancelAsk(app, ask, `${userId === OWNER ? "本人" : userName(app, userId)}已经确认了这一版`);
  const fresh = getProto(app, id);
  const confirmed = versionOf(app, id, seq)!;
  const md = deliveryPackage(app, fresh, confirmed);
  let pkg: { id: string; url: string } | null = null;
  const holder = confirmed.runId ?? fresh.runId;
  if (holder) {
    const { attachBytes } = await import("../../../agents/artifacts.ts");
    const art = await attachBytes(app, holder, Buffer.from(md, "utf8"), `原型交付包-${fresh.id}-v${seq}.md`, { source: "check", by: "host", caption: `原型「${fresh.title}」第 ${seq} 版的交付包` });
    pkg = { id: art.id, url: art.url };
  }
  const who = userId === OWNER ? "本人" : userName(app, userId);
  if (fresh.itemId) {
    const { addItemEvent, findItem } = await import("../../../items/store.ts");
    if (findItem(app, fresh.itemId))
      addItemEvent(app, fresh.itemId, "note", `原型「${fresh.title}」第 ${seq} 版由${who}确认，作为开发和走查的基准（分支 ${fresh.branch}，提交 ${confirmed.commit.slice(0, 10)}）。${pkg ? `交付包：[原型交付包](${pkg.url})` : ""}\n\n${md}`, "agent", [], holder ?? undefined);
  }
  await say(app, fresh, `原型「${fresh.title}」第 ${seq} 版已由${who}确认，之后再改要重新确认。${pkg ? `交付包：[原型交付包](${pkg.url})` : ""}`, { uidesignProto: fresh.id, version: seq, confirmed: true });
  // The first of the four completion stages (loops/uidesign/protos/promote.ts).
  const { noteConfirmed } = await import("./promote.ts");
  noteConfirmed(app, fresh, confirmed, userId);
  return { proto: getProto(app, id), version: confirmed, package: pkg };
}

/** The delivery package (Markdown): what the host knows, and what the prototyper wrote in its handoff. */
export function deliveryPackage(app: App, p: UiProto, v: ProtoVersion): string {
  const h = p.handoff;
  const who = (u: string | null) => (!u ? "" : u === OWNER ? "本人" : userName(app, u));
  const lines = [
    `# 原型交付包：${p.title}`,
    `- 原型：${p.id}（第 ${v.seq} 版，${v.confirmedBy ? `${who(v.confirmedBy)}于 ${v.confirmedAt} 确认` : "未确认"}）`,
    `- 仓库：${p.repoSpaceId}，分支 ${p.branch}，提交 ${v.commit}，基线 ${p.base ?? ""}`,
    `- 发起人：${who(p.createdBy)}${p.designer ? `；设计同学：${who(p.designer)}` : ""}${p.itemId ? `；事项：${p.itemId}` : ""}${p.briefId ? `；简报：${p.briefId}` : ""}`,
    "",
    "## 原始需求",
    "",
    p.request,
    "",
    "## 做了什么",
    "",
    h?.done ?? `（处理者没有交交付说明；以下是最后一版的说明）\n\n${v.note}`,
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
export function handoffProto(app: App, runId: string, a: HandoffArgs): string {
  const p = protoOfRun(app, runId);
  if (!p.version) throw new HttpError(400, "还没有交过版本：先交一版，再交交付说明");
  const h: ProtoHandoff = { done: a.done, ...(a.not_done ? { notDone: a.not_done } : {}), ...(a.apis?.length ? { apis: a.apis } : {}), ...(a.deviations?.length ? { deviations: a.deviations } : {}), ...(a.note ? { note: a.note } : {}), version: p.version, at: now() };
  touch(app, p.id, { handoff: JSON.stringify(h) });
  return `交付说明已记下（第 ${p.version} 版）。确认时宿主把它和场景、改动的文件一起整理成交付包${p.itemId ? `挂在事项 ${p.itemId} 上` : "存成运行产物"}。之后又改了的话，再交一次。`;
}

/** Give a prototype up: its cards go, its preview stops, its workspace goes back to the pool. */
export async function dropProto(app: App, userId: string, id: string, reason?: string): Promise<UiProto> {
  const p = getProto(app, id);
  if (!readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  if (userId !== OWNER && userId !== p.createdBy) throw new HttpError(403, "只有发起人或本人能放弃原型");
  if (p.status === "dropped") return p;
  touch(app, id, { status: "dropped" });
  const v = p.version ? versionOf(app, id, p.version) : null;
  for (const ask of v?.askIds ?? []) cancelAsk(app, ask, "原型已经放弃");
  if (p.runId) {
    const { cancelRun } = await import("../../../agents/runs.ts");
    const st = one<{ status: string }>(app.db, "select status from runs where id = ?", p.runId)?.status;
    if (st === "queued" || st === "running") cancelRun(app, p.runId);
  }
  if (p.previewId) {
    const { previewRoute, stopPreview } = await import("../../../agents/previews.ts");
    const s = previewRoute(app, p.previewId).state;
    if (s === "running" || s === "starting") stopPreview(app, p.previewId, `原型已经放弃${reason ? `：${reason}` : ""}`);
  }
  if (p.holderRunId) {
    for (const wt of ((getRunSafe(app, p.holderRunId)?.output.worktrees ?? []) as WorktreeRef[])) {
      if (wt.slot) releaseWorkspace(p.holderRunId, wt);
      else if (existsSync(wt.path)) {
        const root = getSpace(app, wt.space).rootPath;
        if (root) git(root, ["worktree", "remove", "--force", wt.path]);
      }
    }
  }
  return getProto(app, id);
}

// ---- reading the progress ------------------------------------------------------------------------

/** `uidesign_proto_status`: where a prototype stands, for anyone who may read it. `keyLink`: whoever started it asks for a link people without an account can open. */
export async function protoStatusText(app: App, userId: string, id: string, opts: { keyLink?: boolean } = {}): Promise<string> {
  readProto(app, userId, id);
  // A delegation to production code that has passed review and was not noticed yet (loops/uidesign/protos/promote.ts).
  await (await import("./promote.ts")).settleProtoPromotion(app, id);
  const p = await withSceneLinks(app, readProto(app, userId, id));
  const who = (u: string) => (u === OWNER ? "本人" : userName(app, u));
  const label: Record<ProtoStatus, string> = { drafting: "还在做第一版", review: "等确认", confirmed: `第 ${p.confirmedVersion} 版已确认`, dropped: "已放弃" };
  const { previewShare } = await import("../../../agents/preview-access.ts");
  const share = p.previewId ? previewShare(app, p.previewId) : null;
  const origin = share?.url ?? null;
  const lines = [
    `原型「${p.title}」（${p.id}）：${label[p.status]}，当前第 ${p.version} 版。仓库 ${p.repoSpaceId}，分支 ${p.branch}；发起人 ${who(p.createdBy)}${p.designer ? `，设计同学 ${who(p.designer)}` : ""}${p.itemId ? `，事项 ${p.itemId}` : ""}。`,
    p.runId ? `处理者最近的运行：${p.runId}` : "",
    p.previewId ? (origin ? `预览：${origin}（登录 omem 后打开）` : `预览 ${p.previewId}：${share?.reason ?? "这台 omem 没有开预览端口"}，只能本人经 omem peer open 打开`) : "预览：还没有",
  ];
  const { stagesText } = await import("./promote.ts");
  const stages = stagesText(app, p);
  if (stages) lines.push(stages);
  if (opts.keyLink) {
    if (userId !== p.createdBy && userId !== OWNER) lines.push("钥匙链接只有发起人能要。");
    else if (!p.previewId || !origin) lines.push("没有可以给钥匙链接的预览（还没起预览，或没有开预览端口）。");
    else {
      const { createPreviewKey } = await import("../../../agents/preview-access.ts");
      const k = createPreviewKey(app, p.previewId, userId, { label: `原型 ${p.id}` });
      lines.push(`钥匙链接（没有账号的人也能开，${k.expiresAt} 过期，生成者或本人可作废）：${origin}?k=${k.key}`);
    }
  }
  for (const v of p.versions.slice(-10)) {
    lines.push(`## 第 ${v.seq} 版${v.confirmedAt ? `（${who(v.confirmedBy!)}已确认）` : ""}${v.failing ? "（有没过的检查）" : ""}`);
    lines.push(`${truncate(v.note, 300)}\n检查：${checksLine(v.checks)}`);
    lines.push(v.scenes.map((s) => `- ${s.title ? `${s.title}（${s.name}）` : s.name}：${s.url ?? s.path}${s.opened === false ? "（打不开）" : ""}${s.shot ? ` 截图 ${s.shot.url}` : ""}`).join("\n"));
  }
  if (p.versions.length > 10) lines.push(`（更早的 ${p.versions.length - 10} 个版本没列出）`);
  return lines.filter(Boolean).join("\n\n");
}

registerAskHandler(CONFIRM, async (app, ask, context) => {
  if (ask.status !== "answered" || ask.choice !== 0) return;
  const p = one<Row>(app.db, "select * from uidesign_protos where id = ?", String(context.protoId));
  if (!p || p.version !== Number(context.version)) return;
  await confirmProto(app, ask.answeredBy ?? ask.userId, p.id, Number(context.version));
}, (_app, ask, _context, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有收到这张卡片的人能确认这一版");
});

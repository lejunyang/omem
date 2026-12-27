/**
 * Turning a confirmed prototype into production code (docs/v2/loops/ui-design.md §6.5): an ordinary
 * delegation (checks and review in full) whose task the host writes from the delivery package, and
 * the prototype's completion in four stages, each with who, when and on what grounds:
 *
 *   confirmed (the version confirmed) → migrated (the delegation passed review) →
 *   integrated (real interfaces connected) → gated (the launch checks passed)
 *
 * A stage is only ever the next one: none is skipped or written back. The host records `confirmed`
 * when a version is confirmed and `migrated` when the delegation passes review; `integrated` and
 * `gated` come from a person, or (integrated only) from a check command the host ran and saw pass. An
 * Agent declares none of them. The repository's promote check (`uidesign.repoProto.promote.check`, such
 * as “no mocks in the production build”) runs with the delegation's checks; its result is kept as the
 * grounds for `gated`, which a person still confirms. Each stage goes onto the item's timeline.
 *
 * C2 (the walkthrough against the confirmed version) hooks in with `onProtoStage`.
 */
import { existsSync, readFileSync } from "node:fs";
import type { App, AppEvent } from "../../../core/app.ts";
import { all, one, run, tx, dbBegun, dbTurn, dbTurnAtFirstQuery, dbStart } from "../../../core/db.ts";
import { defaultBaseRef, resolveRef } from "../../../core/git.ts";
import { getSpace } from "../../../core/spaces.ts";
import { accessibleSpaces, canWrite, OWNER, userName } from "../../../core/users.ts";
import { HttpError, json, now, truncate } from "../../../core/util.ts";
import { can, runAudience } from "../../../kernel/identity/permissions.ts";
import type { Promotion } from "./store.ts";
import { deliveryPackage, getProto, versionOf, say, type ProtoPromote, type ProtoStage, type ProtoStageRecord, type ProtoVersion, type UiProto } from "./index.ts";
import { repoProtoOf } from "./repo-proto.ts";

export const STAGES: ProtoStage[] = ["confirmed", "migrated", "integrated", "gated"];
export const STAGE_LABEL: Record<ProtoStage, string> = { confirmed: "原型确认", migrated: "前端迁移完成", integrated: "真实接口接入完成", gated: "上线检查通过" };
export const PROMOTE_SKILL = "uidesign-promote";

/** Who records a stage: a person (with a note), the host (from a confirmation, a delegation, a check it ran), or an Agent (never allowed). */
export type StageActor = { kind: "person"; userId: string } | { kind: "host" } | { kind: "agent"; runId?: string | null };
export type StageGrounds = { version?: number; commit?: string; runId?: string; check?: ProtoStageRecord["check"]; note?: string };

/** The count lets a design reviewer detect a newer attempt even when the work itself is private. */
type ExpectedPromotion = { promoteRunId?: string | null; attempt?: number };
const attemptOf = (p: UiProto) => p.promote ? (p.promote.previous?.length ?? 0) + 1 : 0;
function requireSameWork(p: UiProto, expected: ExpectedPromotion) {
  if ((expected.promoteRunId !== undefined && (p.promote?.runId ?? null) !== expected.promoteRunId)
    || (expected.attempt !== undefined && attemptOf(p) !== expected.attempt)) throw new HttpError(409, "转正交办已经变化，请刷新后重试");
}

const at = (s: ProtoStage | null) => (s ? STAGES.indexOf(s) : -1);
const who = async (app: App, u: string) => (u === "host" ? "宿主" : u === OWNER ? "本人" : await userName(app, u));

// ---- listeners (C2 hooks the walkthrough in here) ------------------------------------------------

export type StageListener = (app: App, proto: UiProto, record: ProtoStageRecord) => void | Promise<void>;
const listeners = new Set<StageListener>();
/** Called after every stage recorded (e.g. `migrated`: walk the production code through against the confirmed version). Returns the way to stop listening. */
export function onProtoStage(fn: StageListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- the four stages -------------------------------------------------------------------------------

/** May this person confirm a stage: the owner, whoever started the prototype, its designer, whoever started the promotion, or someone who may delegate coding in its repository. */
export async function mayStage(app: App, p: UiProto, userId: string) {
  if (userId === OWNER || userId === p.createdBy || userId === p.designer) return true;
  if (userId === p.promote?.by && (await promotionOf(app, p))?.version === p.confirmedVersion) return true;
  return await can(app, userId, "code.delegate", p.repoSpaceId) && await canWrite(app, userId, p.repoSpaceId);
}

/** Why this stage may not be recorded now by this actor; null when it may. */
async function refusal(app: App, p: UiProto, stage: ProtoStage, actor: StageActor, g: StageGrounds): Promise<{ code: number; text: string } | null> {
  const label = STAGE_LABEL[stage];
  if (actor.kind === "agent")
    return { code: 403, text: stage === "integrated" || stage === "gated"
      ? `“${label}”不能由 Agent 自己宣布：要宿主跑的检查命令通过，或由人确认（POST /api/uidesign/protos/${p.id}/stage）`
      : "完成度由宿主按确认和交办的结果记，或由人确认；Agent 不能自己记" };
  if (p.status === "dropped") return { code: 409, text: "这个原型已经放弃了" };
  if (g.version !== undefined && g.version !== p.confirmedVersion) return { code: 409, text: "确认的原型版本已经变化，请刷新后重试" };
  const cur = at(p.stage), want = at(stage);
  if (want < cur) return { code: 409, text: `现在已经是“${STAGE_LABEL[p.stage!]}”，不能往回写成“${label}”` };
  if (want === cur && stage !== "confirmed") return { code: 409, text: `已经是“${label}”了` };
  if (want > cur + 1) return { code: 409, text: `不能跳档：现在是${p.stage ? `“${STAGE_LABEL[p.stage]}”` : "还没确认"}，下一档是“${STAGE_LABEL[STAGES[cur + 1]]}”` };
  if (stage !== "confirmed" && !p.confirmedVersion) return { code: 409, text: "原型还没有确认过版本" };
  if (actor.kind === "person") {
    if (stage === "confirmed") return { code: 400, text: "“原型确认”由确认版本记下（POST …/confirm 或卡片），不在这里写" };
    if (!await mayStage(app, p, actor.userId)) return { code: 403, text: "只有发起人、设计同学、发起转正的人、本人或在这个仓库有交办权的人能确认完成度" };
    if (!g.note?.trim()) return { code: 400, text: `确认“${label}”要写一句说明：凭什么（联调结果、检查记录、上线单……）` };
  }
  if (actor.kind === "host") {
    if (stage === "migrated" && !g.runId) return { code: 400, text: "“前端迁移完成”要有转正交办的运行" };
    if (stage === "integrated" && !g.check?.ok) return { code: 400, text: "宿主只能凭通过的检查命令记“真实接口接入完成”" };
    if (stage === "gated") return { code: 400, text: "“上线检查通过”要人确认；宿主跑的检查结果只作依据" };
  }
  return null;
}

/** Notify only after the stage and its version have committed. Older work never starts a comparison of the new version. */
export async function announceStage(app: App, fresh: UiProto, record: ProtoStageRecord) {
  if (fresh.itemId) { await dbStart(() => timeline(app, fresh, record)); }
  if (record.version !== fresh.confirmedVersion) return;
  for (const fn of listeners) {
    void dbTurn(() => fn(app, fresh, record)).catch((e: Error) => console.warn(`[omem] 原型完成度的挂钩出错：${e.message}`));
    await dbBegun();
  }
}

async function timeline(app: App, p: UiProto, r: ProtoStageRecord) {
  const { addItemEvent, findItem } = await import("../../../context/items/store.ts");
  if (!await findItem(app, p.itemId!)) return;
  await addItemEvent(app, p.itemId!, "note", `原型「${p.title}」完成度：${await recordText(app, r)}`, r.via === "person" ? "user" : "agent", [], r.runId);
}

/** One stage as a line: what, who, when, grounds. */
export async function recordText(app: App, r: ProtoStageRecord): Promise<string> {
  const grounds = [
    r.version ? `第 ${r.version} 版${r.commit ? `（提交 ${r.commit.slice(0, 10)}）` : ""}` : "",
    r.runId ? `运行 ${r.runId}` : "",
    r.check ? `检查 ${r.check.command} ${r.check.ok ? "通过" : "没过"}${r.check.commit ? `（提交 ${r.check.commit.slice(0, 10)}）` : ""}` : "",
    r.note ?? "",
  ].filter(Boolean).join("；");
  return `${STAGE_LABEL[r.stage]}，${await who(app, r.by)}${r.via === "person" ? "确认" : "记下"}，${r.at}${grounds ? `。依据：${grounds}` : ""}`;
}

/**
 * Record a stage. `person`: confirming by hand, with a note. `host`: from what the host saw. `agent`:
 * refused. The stage must be the next one (the same one only for `confirmed`, again after a new version).
 */
export async function recordStage(app: App, id: string, stage: ProtoStage, actor: StageActor, g: StageGrounds = {}, expected: ExpectedPromotion = {}): Promise<UiProto> {
  const { fresh, record } = await tx(app.db, async () => {
    // Serialize a human decision with a new confirmation, retry, or review of an earlier version.
    await run(app.db, "update uidesign_protos set updated_at = ? where id = ?", now(), id);
    const p = await getProto(app, id);
    if (actor.kind === "person") {
      const spaces = await accessibleSpaces(app, actor.userId);
      if (spaces && !spaces.includes(p.spaceId) && !spaces.includes(p.repoSpaceId)) throw new HttpError(404, `没有这个原型：${id}`);
    }
    const no = await refusal(app, p, stage, actor, g);
    if (no) throw new HttpError(no.code, no.text);
    requireSameWork(p, expected);
    const record: ProtoStageRecord = {
      ...g, stage, by: actor.kind === "person" ? actor.userId : "host", via: actor.kind === "person" ? "person" : "host",
      at: now(), version: p.confirmedVersion ?? undefined, note: g.note?.trim() || undefined,
    };
    const stages = [...p.pastStages, ...p.stages, record];
    await run(app.db, "update uidesign_protos set stage = ?, stages = ?, updated_at = ? where id = ?", stage, JSON.stringify(stages), now(), id);
    return { fresh: await getProto(app, id), record };
  });
  await announceStage(app, fresh, record);
  return fresh;
}

/** Where the four stages stand, for the web: each with its record when reached, and which comes next. */
export function protoStages(p: UiProto) {
  const cur = at(p.stage);
  return {
    current: p.stage,
    next: cur + 1 < STAGES.length ? STAGES[cur + 1] : null,
    steps: STAGES.map((stage, i) => ({ stage, label: STAGE_LABEL[stage], done: i <= cur, record: [...p.stages].reverse().find((r) => r.stage === stage) ?? null })),
    promote: p.promote,
  };
}

/** Backfill an old link only from an explicit record of this prototype and this work. */
async function promotionOf(app: App, p: UiProto) {
  const job = p.promote;
  if (!job || (job.version && Number.isSafeInteger(job.version) && job.version > 0)) return job;
  const r = await one<{ input: string }>(app.db, "select input from runs where id = ? and kind = 'code'", job.runId);
  const request = json<{ uidesignPromote?: { protoId: string; version: number } }>(r?.input, {}).uidesignPromote;
  const version = request?.protoId === p.id ? request.version
    : [...p.pastStages, ...p.stages].find(s => s.stage === "migrated" && s.runId === job.runId)?.version;
  return { ...job, version: version && Number.isSafeInteger(version) && version > 0 ? version : undefined };
}

/** A passed review still waits for someone to apply, push or discard it. A failed round is retried on the same work. */
async function promotionState(app: App, p: UiProto) {
  const job = await promotionOf(app, p);
  const ready = p.status === "confirmed" && p.carrier === "repo" && p.version === p.confirmedVersion;
  if (!job) return { job, ended: false, status: "", canStart: ready && p.stage === "confirmed", discarded: false };
  const { codeWork, roundsOf } = await import("../../coding/tasks/code-works.ts");
  const work = await codeWork(app, job.runId);
  const ended = work?.stage.group === "ended";
  const older = !!job.version && job.version < p.version;
  let discarded = false;
  if (ended && !older && work.stage.cls !== "ok" && !work.repos.some(r => r.pushedAt)) {
    const rounds = await roundsOf(app, [work.rootId]);
    const { getRun } = await import("../../../kernel/agent/run/runs.ts");
    const pushed = (await getRun(app, work.rootId)).output.pushed;
    discarded = rounds.some(r => !!r.discarded_at) && !rounds.some(r => r.applied_at || r.superseded)
      && (!pushed || (Array.isArray(pushed) && !pushed.length));
  }
  const canStart = ready && ended && ((older && p.stage === "confirmed") || (discarded && job.version === p.version));
  return { job, ended, status: work?.stage.text ?? "本机没有交办记录", canStart, discarded };
}

type JobView = { runId?: string; at?: string; status: string; ended: boolean; branch?: string; stages?: ProtoStageRecord[] };
type VersionHistory = { version: number | null; stages: ProtoStageRecord[]; jobs: JobView[] };

/** The same scope as /api/code-works. A round may have read other spaces. */
export async function visiblePromotionIds(app: App, userId: string, roots: string[]) {
  if (!roots.length) return undefined;
  const visibleTo = await runAudience(app, userId, "code.work.view");
  if (!visibleTo) return undefined;
  const { listCodeWorks } = await import("../../coding/tasks/code-works.ts");
  const visible = new Set<string>();
  for (let i = 0; i < roots.length; i += 200) {
    const works = await listCodeWorks(app, { roots: roots.slice(i, i + 200), ended: true, limit: 200, visibleTo });
    for (const w of works) visible.add(w.rootId);
  }
  return visible;
}

// The host's notes include run ids and commands. Filtering just the link would still reveal a private job.
const publicSteps = (steps: ProtoStageRecord[]) => steps.map(({ stage, version, at, by, via }) => ({ stage, version, at, by, via }));
export function promotionSummary(p: UiProto, visible: Set<string> | undefined, job = p.promote) {
  const readable = !job || !visible || visible.has(job.runId);
  return {
    stages: readable ? p.stages : publicSteps(p.stages),
    promote: job && readable ? { ...job, previous: undefined } : null,
  };
}

/** Latest work first, plus all earlier attempts and the four steps of each version. */
export async function promotionHistory(app: App, p: UiProto, userId: string) {
  const { job, ended, status, canStart } = await promotionState(app, p);
  const history = new Map<number | null, VersionHistory>();
  const group = (version?: number) => {
    const key = version ?? null;
    if (!history.has(key)) history.set(key, { version: key, jobs: [], stages: [] });
    return history.get(key)!;
  };
  const visible = await visiblePromotionIds(app, userId, job ? [job.runId, ...(job.previous ?? []).map(v => v.runId)] : []);
  const add = (entry: Promotion, status: string, ended: boolean, stages?: ProtoStageRecord[]) => {
    const { runId, at, branch } = entry;
    group(entry.version).jobs.push(visible && !visible.has(runId)
      ? { status: "交办不可见", ended, stages: [] }
      : { runId, at, branch, status, ended, stages });
  };
  if (job) {
    add(job, status, ended);
    for (const before of [...(job.previous ?? [])].reverse()) add(before, before.outcome, true, before.stages);
  }
  for (const step of p.pastStages) group(step.version).stages.push(step);
  if (p.confirmedVersion && history.has(p.confirmedVersion)) group(p.confirmedVersion).stages = p.stages;
  if (visible) {
    for (const h of history.values()) if (!h.jobs[0]?.runId) h.stages = publicSteps(h.stages);
  }
  return { history: [...history.values()], canStart, ...promotionSummary(p, visible, job), attempt: attemptOf(p) };
}

/** The stages as text (uidesign_proto_status). */
export async function stagesText(app: App, p: UiProto, userId: string): Promise<string> {
  if (!p.stage && !p.promote) return "";
  const lines = [`## 完成度：${p.stage ? STAGE_LABEL[p.stage] : "还没确认"}`];
  const { history, stages, promote } = await promotionHistory(app, p, userId);
  for (const r of stages) lines.push(`- ${await recordText(app, r)}`);
  const next = protoStages(p).next;
  for (const h of history) {
    const version = h.version ? `第 ${h.version} 版` : "未记录版本";
    for (const j of h.jobs) {
      lines.push(`- ${version}转正交办：${j.runId ?? ""}（${j.status}${j.branch ? `，分支 ${j.branch}` : ""}）`);
      for (const r of j.stages ?? []) lines.push(`  - ${await recordText(app, r)}`);
    }
    if (h.version !== p.confirmedVersion) for (const r of h.stages) lines.push(`  - ${await recordText(app, r)}`);
  }
  if (promote?.version === p.confirmedVersion && promote?.gateCheck) {
    const gate = promote.gateCheck;
    lines.push(`- 上线检查的依据：${gate.command} ${gate.ok ? "通过" : "没过"}（${gate.at}）；“上线检查通过”仍要人确认`);
  }
  if (next && next !== "migrated") lines.push(`下一档“${STAGE_LABEL[next]}”由人确认（带一句说明）。`);
  return lines.join("\n");
}

// ---- the delegation ----------------------------------------------------------------------------------

/** A skill's text from the library (built-in plugins seed theirs there); null when it is not there. */
async function skillText(app: App, name: string): Promise<string | null> {
  const { findSkill } = await import("../../../kernel/agent/prompt/specs.ts");
  try {
    return findSkill(app, name)?.body ?? null;
  } catch {
    return null;
  }
}
/** The checklist: from the library, else from the built-in plugin's own folder. */
async function checklistText(app: App): Promise<string | null> {
  return (await skillText(app, PROMOTE_SKILL)) ?? (existsSync(PLUGIN_SKILL) ? readFileSync(PLUGIN_SKILL, "utf8").replace(/^---[\s\S]*?---\s*/, "") : null);
}

const PLUGIN_SKILL = new URL(`../plugin/skills/${PROMOTE_SKILL}/SKILL.md`, import.meta.url);

export type PromoteInput = ExpectedPromotion & {
  userId: string;
  id: string;
  version?: number;
  /** The new branch's name; a temporary one (the coder renames it) when not given. */
  branch?: string;
  /** What the person adds: priorities, what is known about the real interfaces. */
  note?: string;
  /** The run it was asked from (the assistant's turn), so the results come back there. */
  parentRunId?: string | null;
};

/**
 * Turn a confirmed prototype into production code: one delegation, from the repository's main line,
 * with a task the host writes from the delivery package and the repository's promote conventions.
 * Who may: whoever may delegate coding (code.delegate) in the repository and write it.
 */
export async function promoteProto(app: App, a: PromoteInput): Promise<{ proto: UiProto; runId: string; task: string }> {
  const p = await getProto(app, a.id);
  const requireAccess = async () => {
    const spaces = await accessibleSpaces(app, a.userId);
    if (spaces && !spaces.includes(p.spaceId) && !spaces.includes(p.repoSpaceId)) throw new HttpError(404, `没有这个原型：${a.id}`);
    if (a.userId !== OWNER && !await can(app, a.userId, "code.delegate", p.repoSpaceId)) throw new HttpError(403, `${await userName(app, a.userId)}在仓库空间 ${p.repoSpaceId} 没有交办编码的权限（code.delegate），转成正式代码是一次交办`);
    if (!await canWrite(app, a.userId, p.repoSpaceId)) throw new HttpError(403, `不能在仓库空间 ${p.repoSpaceId} 里交办`);
  };
  await requireAccess();
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  if (p.carrier !== "repo") throw new HttpError(400, "独立页面的原型不在业务仓库里：转成正式代码时用 delegate_code 交办，任务里附上它的交付包（uidesign_proto_status 能看到）");
  if (a.version !== undefined && a.version !== p.version) throw new HttpError(409, "原型已有新版，请刷新后再转正");
  if (p.status !== "confirmed" || !p.confirmedVersion || p.version !== p.confirmedVersion) throw new HttpError(409, p.confirmedVersion ? `第 ${p.version} 版还没确认：确认最新一版后再转正` : "原型还没有确认过版本：确认之后才能转成正式代码");
  const v = await versionOf(app, p.id, p.confirmedVersion);
  if (!v) throw new HttpError(409, `找不到确认的第 ${p.confirmedVersion} 版`);
  if (!v.confirmedAt) throw new HttpError(409, "这一版还没有确认记录");
  if (p.promote) await settleProtoPromotion(app, p.id);
  const repo = await getSpace(app, p.repoSpaceId);
  if (!repo.rootPath) throw new HttpError(400, `仓库空间 ${repo.id} 没有关联目录`);
  const branch = a.branch?.trim() || undefined;
  if (branch) {
    const { openDelegationOn } = await import("../../coding/review/review-fix.ts");
    const open = await openDelegationOn(app, [repo.id], branch, a.userId);
    if (open) throw new HttpError(409, `分支 ${branch} 上已有没确认的交办 ${open.id}（${open.title}）`);
  }
  const conv = repoProtoOf(repo)?.promote;
  const baseCheck = (repo.settings.checkCommand as string | undefined)?.trim();
  const checkCommand = [baseCheck, conv?.check?.trim()].filter(Boolean).join(" && ") || undefined;
  const mainLine = defaultBaseRef(repo.rootPath) ?? "HEAD";
  const start = resolveRef(repo.rootPath, mainLine);
  // The item, when the person may write it; another repository than the item's code makes it background only.
  let itemId: string | undefined;
  let contextItemId: string | undefined;
  if (p.itemId) {
    const { findItem } = await import("../../../context/items/store.ts");
    const { itemAccess } = await import("../../../context/items/access.ts");
    const item = await findItem(app, p.itemId);
    if (item && await itemAccess(app, a.userId, item, "write")) {
      const { workItem } = await import("../../../context/items/work/materials.ts");
      ({ itemId, contextItemId } = await workItem(app, p.itemId, [repo.id]));
    }
  }
  const checklist = await checklistText(app);
  const repoSkill = conv?.skill ? await skillText(app, conv.skill) : null;
  const task = await promoteTask(app, { p, v, mainLine, start: start?.commit, checkCommand, promoteCheck: conv?.check, repoSkill: conv?.skill ? { name: conv.skill, body: repoSkill } : null, checklist, note: a.note });
  const { homeSpace } = await import("../../coding/code.ts");
  const { queueCodeWork } = await import("../../coding/code-delegate.ts");
  const spaceId = await homeSpace(app, undefined, itemId, [repo.id]);
  const r = await tx(app.db, async () => {
    // Lock this version before looking at the preceding job. A competing click sees the newly queued job.
    const locked = await run(app.db, `update uidesign_protos set updated_at = ? where id = ? and version = ? and confirmed_version = ? and status = 'confirmed'`, now(), p.id, v.seq, v.seq);
    if (!locked.changes) throw new HttpError(409, "原型已变化，请刷新后再转正");
    const current = await getProto(app, p.id);
    if (current.repoSpaceId !== p.repoSpaceId || current.spaceId !== p.spaceId) throw new HttpError(409, "原型所在空间已变化，请刷新后再转正");
    await requireAccess();
    requireSameWork(current, a);
    const { job, canStart, status, ended, discarded } = await promotionState(app, current);
    if (!canStart) {
      if (!job) throw new HttpError(409, "这一版已经迁移，不能重复转正");
      if (!ended) throw new HttpError(409, "已经有一个转正交办尚未收尾，请到原交办处理");
      if (!job.version) throw new HttpError(409, "原交办没有记录版本，请先核对原交办");
      throw new HttpError(409, "这一版已经有转正交办，不能重复发起");
    }
    const r = await queueCodeWork(app, {
      spaceId,
      title: truncate(`转正：${p.title}`, 80),
      input: {
        task, repos: [repo.id], ...(checkCommand ? { checks: { [repo.id]: checkCommand } } : {}),
        ...(itemId ? { itemId } : {}), ...(contextItemId ? { contextItemId } : {}),
        ...(start ? { startCommits: { [repo.id]: start.commit } } : {}), ...(branch ? { branchNames: { [repo.id]: branch } } : {}),
        uidesignPromote: { protoId: p.id, version: v.seq },
      },
      ...(a.parentRunId ? { parentId: a.parentRunId } : {}),
      userId: a.userId,
    });
    const promote: ProtoPromote = {
      runId: r.id, by: a.userId, at: now(), version: v.seq, ...(branch ? { branch } : {}),
      ...(checkCommand ? { checkCommand } : {}), ...(conv?.check ? { promoteCheck: conv.check } : {}), ...(conv?.skill ? { skill: conv.skill } : {}),
    };
    if (job) {
      const { previous = [], ...entry } = job;
      promote.previous = [...previous, { ...entry, outcome: status, ...(discarded ? { stages: current.stages } : {}) }];
      if (discarded) {
        const stages = [...current.pastStages, ...current.stages.filter(s => s.stage === "confirmed")];
        await run(app.db, "update uidesign_protos set stage = 'confirmed', stages = ? where id = ?", JSON.stringify(stages), current.id);
      }
    }
    await run(app.db, "update uidesign_protos set promote = ?, promote_run_id = ?, updated_at = ? where id = ?", JSON.stringify(promote), r.id, now(), p.id);
    return r;
  });
  const fresh = await getProto(app, p.id);
  if (fresh.itemId && (itemId || contextItemId)) {
    const { addItemEvent, findItem } = await import("../../../context/items/store.ts");
    if (await findItem(app, fresh.itemId)) await addItemEvent(app, fresh.itemId, "note", `原型「${fresh.title}」第 ${v.seq} 版开始转成正式代码：交办 ${r.id}，由${await who(app, a.userId)}发起。`, "agent", [], r.id);
  }
  return { proto: fresh, runId: r.id, task };
}

/** The delegation's task: the package, the confirmed version, the rules of the move, the repository's conventions, the checklist. */
export async function promoteTask(app: App, o: { p: UiProto; v: ProtoVersion; mainLine: string; start?: string; checkCommand?: string; promoteCheck?: string; repoSkill: { name: string; body: string | null } | null; checklist: string | null; note?: string }): Promise<string> {
  const { p, v } = o;
  const scenes = v.scenes.map((s) => `- ${s.title ? `${s.title}（${s.name}）` : s.name}：${s.path}${s.url ? ` · ${s.url}` : ""}`).join("\n");
  return [
    `# 原型转正：${p.title}`,
    `这是一次“原型转正”的交办：把已经确认的原型迁成能上线的正式代码。评审时也按这一点看：视觉和各状态以确认的版本为准，迁移不重新设计；重点看演示依赖拆干净没有、真实接口和权限接上没有、Mock 有没有进线上产物。`,
    o.note?.trim() ? `## 发起人的补充\n\n${o.note.trim()}` : "",
    "## 确认的版本",
    [
      `- 原型 ${p.id} 第 ${v.seq} 版，${v.confirmedBy ? `${await who(app, v.confirmedBy)}于 ${v.confirmedAt} 确认` : "已确认"}`,
      `- 原型分支 ${p.branch}，提交 ${v.commit}（基线 ${p.base ?? "未知"}）。原型代码只作参照：git show ${v.commit.slice(0, 12)} -- <文件> 看它怎么写的，不要合并或挑拣这条分支`,
      `- 场景（每个状态一个，迁完各状态都要在正式代码里能到）：\n${scenes.replace(/^/gm, "  ")}`,
    ].join("\n"),
    "## 做法的硬要求",
    [
      `1. 从最新主干（${o.mainLine}${o.start ? `，${o.start.slice(0, 10)}` : ""}）新开的分支上做，只迁这件需求的业务代码：不带原型运行时（开关、场景切换、演示面板）和原型分支上的无关改动。`,
      "2. 拆掉演示依赖：开关、演示参数、写死的数据、只为演示加的分支和组件。",
      "3. 接真实接口、权限和埋点。接口还没确认的部分保留一层明确标出的 Mock（集中放、有注释、默认不进线上），在最后的说明里列为“未接入”；不能把 Mock 下验证过说成接好了。",
      "4. 视觉和各状态以确认的版本为准，迁移不重新设计。确实要改的（真实数据撑破了排版之类），在说明里写清楚改了什么、为什么。",
      "5. Mock 和演示代码不进线上产物，用仓库的检查命令验证。",
    ].join("\n"),
    o.checkCommand ? `## 检查\n\n这次交办的检查命令：\`${o.checkCommand}\`${o.promoteCheck ? `\n\n其中 \`${o.promoteCheck}\` 是仓库为转正配的检查（如“线上产物里没有 Mock”），它通过是“上线检查通过”的依据之一（那一档仍由人确认）。` : ""}` : "",
    o.repoSkill ? `## 仓库自己的转正做法（技能 ${o.repoSkill.name}）\n\n${o.repoSkill.body ? truncate(o.repoSkill.body.trim(), 8000) : "（这台机器上找不到这个技能，按下面的检查表做）"}` : "",
    "## 交付包",
    (await deliveryPackage(app, p, v)).replace(/^# /m, "### ").replace(/^## /gm, "#### "),
    `## 原型转正检查表（技能 ${PROMOTE_SKILL}，编码和评审都按它过一遍）`,
    o.checklist ? o.checklist.trim().replace(/^# .*\n+/, "") : `（检查表没读到：按上面的硬要求做，交互、加载、上传、依赖、接口约定、上线门禁各查一遍。）`,
    "## 最后的说明里写清",
    "- 迁了哪些文件、拆掉了哪些演示依赖；\n- 每个接口：已接真实接口，还是“未接入”（保留了 Mock，原因）；\n- 各状态在正式代码里怎么到；\n- 和确认的版本不一样的地方和原因。",
  ].filter(Boolean).join("\n\n");
}

// ---- noticing that the delegation passed review --------------------------------------------------

/**
 * The prototype's promotion, if its delegation has passed review (or was pushed) and the prototype
 * is not past `confirmed` yet: `migrated`, with the round as grounds and the promote check's result
 * kept for `gated`. Said where the prototype is followed. Safe to call any time.
 */
export async function settleProtoPromotion(app: App, id: string): Promise<UiProto> {
  const p = await getProto(app, id);
  const job = await promotionOf(app, p);
  if (!job?.version || !p.confirmedVersion || job.version > p.confirmedVersion || p.status === "dropped") return p;
  const version = job.version;
  const migrated = (proto: UiProto) => [...proto.pastStages, ...proto.stages].some(s => s.version === version && s.stage === "migrated");
  if (migrated(p)) return p;
  const { codeWork } = await import("../../coding/tasks/code-works.ts");
  const w = await codeWork(app, job.runId);
  if (!w) return p;
  const last = w.roundList.at(-1);
  const shipped = w.stage.key === "ended" && w.stage.cls === "ok" && !w.branchReview;
  const approved = w.stage.group !== "ended" && last?.status === "done" && last.verdict === "approved";
  if (!approved && !shipped) return p;
  let gate: ProtoPromote["gateCheck"];
  if (job.promoteCheck && job.checkCommand) {
    const { checkHistoryOf } = await import("../../coding/checks/code-check-state.ts");
    // A delegation by tasks keeps check evidence per commit; one by rounds keeps each round's check with its repositories.
    const ev = (await checkHistoryOf(app, w.rootId)).find((e) => e.space === p.repoSpaceId && e.full === job.checkCommand && e.mode !== "skip");
    if (ev) gate = { command: job.promoteCheck, ok: ev.passed, commit: ev.head, runId: w.latestId, at: now() };
    else {
      const { getRun } = await import("../../../kernel/agent/run/runs.ts");
      for (const round of [...w.roundList].reverse()) {
        const c = (((await getRun(app, round.id)).output.repos ?? []) as { space: string; check?: { command: string; code: number; commit?: string } | null }[])
          .find((x) => x.space === p.repoSpaceId)?.check;
        if (c?.command !== job.checkCommand) continue;
        gate = { command: job.promoteCheck, ok: c.code === 0, ...(c.commit ? { commit: c.commit } : {}), runId: round.id, at: now() };
        break;
      }
    }
  }
  const record: ProtoStageRecord = {
    stage: "migrated", by: "host", via: "host", at: now(), runId: w.latestId, version,
    ...(gate ? { check: { command: gate.command, ok: gate.ok, commit: gate.commit, runId: gate.runId } } : {}),
    note: `转正交办 ${w.rootId}${approved ? "评审通过" : "已推送"}（共 ${w.rounds} 轮）`,
  };
  // A late review can complete an earlier version. Never replace another delegation or advance its stage.
  const fresh = await tx(app.db, async () => {
    const locked = await run(app.db, `update uidesign_protos set updated_at = ? where id = ? and (promote_run_id = ? or promote_run_id is null) and status <> 'dropped'`, now(), id, job.runId);
    if (!locked.changes) return null;
    const current = await getProto(app, id);
    if (current.promote?.runId !== job.runId || migrated(current)) return null;
    const same = current.confirmedVersion === version;
    const stages = same ? [...current.pastStages, ...current.stages, record] : [...current.pastStages, record, ...current.stages];
    const promoted = { ...current.promote, version, ...(gate ? { gateCheck: gate } : {}) };
    await run(app.db, "update uidesign_protos set stage = ?, stages = ?, promote = ?, promote_run_id = ?, updated_at = ? where id = ?",
      same ? "migrated" : current.stage, JSON.stringify(stages), JSON.stringify(promoted), job.runId, now(), id);
    return getProto(app, id);
  });
  if (!fresh) return getProto(app, id);
  await announceStage(app, fresh, record);
  if (fresh.confirmedVersion !== version) return fresh;
  await say(app, fresh, [
    `原型「${fresh.title}」已迁成正式代码（前端迁移完成）：转正交办 ${w.rootId}${approved ? "评审通过" : "已推送"}。`,
    gate ? `仓库的转正检查 \`${gate.command}\` ${gate.ok ? "通过" : "没过"}，这是“上线检查通过”的依据之一。` : "",
    "后面两档“真实接口接入完成”“上线检查通过”由人确认（带一句说明）。",
  ].filter(Boolean).join("\n\n"), { uidesignProto: fresh.id, stage: "migrated" });
  return fresh;
}

const watched = new WeakSet<App>();
/** Notice a promotion's delegation finishing: any code round or review of it that ends. */
export function watchPromotions(app: App) {
  if (watched.has(app)) return;
  watched.add(app);
  const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (e.type !== "run" || e.status !== "done") return;
    const r = await one<{ kind: string }>(app.db, "select kind from runs where id = ?", e.runId);
    if (r?.kind !== "code" && r?.kind !== "review") return;
    void dbTurn(async () => {
      const { workRootOf } = await import("../../coding/tasks/code-tasks.ts");
      const root = await workRootOf(app, e.runId);
      for (const row of await all<{ id: string }>(app.db, "select id from uidesign_protos where promote_run_id = ? limit 5", root)) await settleProtoPromotion(app, row.id);
    }).catch((err: Error) => console.warn(`[omem] 原型转正的交办收尾失败：${err.message}`)); await dbBegun();
  });
  app.events.on("event", listener);
  app.events.once("close", () => app.events.off("event", listener));
}

import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { HttpError, json, now } from "../../../core/util.ts";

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
export type Promotion = {
  runId: string;
  by?: string;
  at?: string;
  /** Older records may only identify the delegation. Never assign it to the latest version by default. */
  version?: number;
  branch?: string;
  /** The repository's check commands for it, the promote check (`repoProto.promote.check`) among them. */
  checkCommand?: string;
  promoteCheck?: string;
  skill?: string;
  /** The promote check's result once the delegation passed review: grounds for `gated`, which a person still confirms. */
  gateCheck?: { command: string; ok: boolean; commit?: string; runId?: string; at: string };
};

/** The latest delegation keeps its indexed run id. Previous entries are flat, oldest first. */
export type ProtoPromote = Promotion & { previous?: (Promotion & { outcome: string; stages?: ProtoStageRecord[] })[] };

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
  pastStages: ProtoStageRecord[];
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

export type Row = {
  id: string; space_id: string; repo_space_id: string; title: string; request: string; created_by: string; conversation_id: string | null; item_id: string | null;
  brief_id: string | null; designer: string | null; carrier: ProtoCarrier; branch: string; base: string | null; status: ProtoStatus; version: number;
  confirmed_version: number | null; preview_id: string | null; holder_run_id: string | null; run_id: string | null; session_id: string | null; handoff: string | null;
  created_at: string; updated_at: string; stage?: ProtoStage | null; stages?: string | null; promote?: string | null; promote_run_id?: string | null;
};
type VersionRow = {
  id: string; proto_id: string; seq: number; commit_sha: string; run_id: string | null; note: string; scenes: string; checks: string; files: string; failing: number;
  ask_ids: string | null; confirmed_by: string | null; confirmed_at: string | null; created_at: string;
};

/** Older hand-entered steps lack a version. They belong with the preceding explicit confirmation. */
function completion(r: Row): Pick<UiProto, "stage" | "stages" | "pastStages" | "promote"> {
  const records = r.stages ? JSON.parse(r.stages) as ProtoStageRecord[] : [];
  let version: number | undefined;
  const stages: ProtoStageRecord[] = [], pastStages: ProtoStageRecord[] = [];
  for (const step of records) {
    if (step.stage === "confirmed" || step.version) version = step.version;
    if (!step.version && version) step.version = version;
    (step.version === r.confirmed_version ? stages : pastStages).push(step);
  }
  const stage = stages.at(-1)?.stage ?? (r.confirmed_version ? "confirmed" : null);
  const saved = json<ProtoPromote | null>(r.promote, null);
  const runId = saved?.runId || r.promote_run_id;
  const promote = runId ? { ...saved, runId } : null;
  return { stage, stages, pastStages, promote };
}

const toProto = (r: Row): UiProto => ({
  id: r.id, spaceId: r.space_id, repoSpaceId: r.repo_space_id, title: r.title, request: r.request, createdBy: r.created_by, conversationId: r.conversation_id,
  itemId: r.item_id, briefId: r.brief_id, designer: r.designer, carrier: r.carrier, branch: r.branch, base: r.base, status: r.status, version: r.version,
  confirmedVersion: r.confirmed_version, previewId: r.preview_id, holderRunId: r.holder_run_id, runId: r.run_id, sessionId: r.session_id,
  handoff: r.handoff ? (JSON.parse(r.handoff) as ProtoHandoff) : null, createdAt: r.created_at, updatedAt: r.updated_at,
  ...completion(r),
});
const toVersion = (r: VersionRow): ProtoVersion => ({
  id: r.id, protoId: r.proto_id, seq: r.seq, commit: r.commit_sha, runId: r.run_id, note: r.note, scenes: JSON.parse(r.scenes) as ProtoScene[],
  checks: JSON.parse(r.checks) as ProtoChecks, files: JSON.parse(r.files) as string[], failing: !!r.failing, askIds: r.ask_ids ? (JSON.parse(r.ask_ids) as string[]) : [],
  confirmedBy: r.confirmed_by, confirmedAt: r.confirmed_at, createdAt: r.created_at,
});

export async function getProto(app: App, id: string): Promise<UiProto> {
  const r = await one<Row>(app.db, "select * from uidesign_protos where id = ?", id);
  if (!r) throw new HttpError(404, `没有这个原型：${id}`);
  return toProto(r);
}
/** The latest versions in chronological order. A long history must still include the current one. */
export async function protoVersions(app: App, id: string, limit = 500): Promise<ProtoVersion[]> {
  const rows = await all<VersionRow>(app.db, "select * from uidesign_proto_versions where proto_id = ? order by seq desc limit ?", id, limit);
  return rows.reverse().map(toVersion);
}
export async function versionOf(app: App, id: string, seq: number): Promise<ProtoVersion | null> {
  const r = await one<VersionRow>(app.db, "select * from uidesign_proto_versions where proto_id = ? and seq = ?", id, seq);
  return r ? toVersion(r) : null;
}
type Patch = { runId?: string; holderRunId?: string; base?: string; previewId?: string; sessionId?: string; version?: number; status?: ProtoStatus; confirmedVersion?: number; handoff?: string };
/** Set what is given (a column given nothing keeps its value; `base` is only filled in once). */
export const touch = (app: App, id: string, f: Patch) =>
  run(app.db, `update uidesign_protos set run_id = coalesce(?, run_id), holder_run_id = coalesce(?, holder_run_id), base = coalesce(base, ?), preview_id = coalesce(?, preview_id),
    session_id = coalesce(?, session_id), version = coalesce(?, version), status = coalesce(?, status), confirmed_version = coalesce(?, confirmed_version), handoff = coalesce(?, handoff),
    updated_at = ? where id = ?`, f.runId ?? null, f.holderRunId ?? null, f.base ?? null, f.previewId ?? null, f.sessionId ?? null, f.version ?? null, f.status ?? null,
    f.confirmedVersion ?? null, f.handoff ?? null, now(), id);

export const readable = async (app: App, userId: string, p: Pick<UiProto, "spaceId" | "repoSpaceId">) => {
  const spaces = await accessibleSpaces(app, userId);
  return !spaces || spaces.includes(p.spaceId) || spaces.includes(p.repoSpaceId);
};
/** A prototype the person may read; one they may not is not there for them. */
export async function readProtoHead(app: App, userId: string, id: string): Promise<UiProto> {
  const p = await getProto(app, id);
  if (!await readable(app, userId, p)) throw new HttpError(404, `没有这个原型：${id}`);
  return p;
}

export async function readProto(app: App, userId: string, id: string): Promise<UiProto & { versions: ProtoVersion[] }> {
  const p = await readProtoHead(app, userId, id);
  return { ...p, versions: await protoVersions(app, id) };
}

export async function listProtos(app: App, userId: string, opts: { spaceId?: string; status?: ProtoStatus; limit?: number } = {}): Promise<UiProto[]> {
  const spaces = await accessibleSpaces(app, userId);
  if (opts.spaceId && spaces && !spaces.includes(opts.spaceId)) throw new HttpError(403, "不能看这个空间");
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const status = opts.status ?? null;
  const inSpace = (s: string) => all<Row>(app.db,
    "select * from uidesign_protos where space_id = ? and (? is null or status = ?) order by updated_at desc limit ?", s, status, status, limit);
  const rows = opts.spaceId ? await inSpace(opts.spaceId)
    : spaces ? (await seqFlatMap(spaces, inSpace)).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit)
    : await all<Row>(app.db, "select * from uidesign_protos where (? is null or status = ?) order by updated_at desc limit ?", status, status, limit);
  return rows.map(toProto);
}

/**
 * The ways a version shows side by side (its scenes' `option`, in the order they first appear); empty when
 * it is one way. Such a version is picked from, not confirmed: the prototyper then narrows it to the one picked.
 */
export function versionOptions(v: Pick<ProtoVersion, "scenes">): string[] {
  const out = [...new Set(v.scenes.map((s) => s.option).filter((o): o is string => !!o))];
  return out.length > 1 ? out : [];
}

/** The prototype whose turn this run is (only its prototyper hands versions in). */
export async function protoOfRun(app: App, runId: string): Promise<UiProto> {
  const r = await one<Row>(app.db, "select * from uidesign_protos where run_id = ?", runId);
  if (!r) throw new HttpError(400, "只有原型处理者在原型的运行里能交版本");
  const p = toProto(r);
  if (p.status === "dropped") throw new HttpError(409, "这个原型已经放弃了");
  return p;
}

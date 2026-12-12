import { modelDisplayName } from "../../../core/ai-keys.ts";
import { runPredicate, type RunAudience } from "../../../auth/run-scope.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { withFollowUp, type RunTrigger } from "../../../core/run-trigger.ts";
import type { RunKind } from "../../../agents/run-kinds.ts";

export type RunStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type Run = {
  /** Background run that found nothing to do; hidden from the default run list. */
  quiet?: boolean;
  id: string;
  kind: RunKind;
  kindLabel?: string;
  spaceId: string | null;
  status: RunStatus;
  title: string;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  profileId: string | null;
  /** Backend, model and effort the run used (its first successful Agent call). */
  ai: { profile: string; model?: string; effort?: string; account?: import("../../../agents/run-account.ts").RunAccount } | null;
  parentId: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  lane: string | null;
  /** How it came about and who was behind it (core/run-trigger.ts); null: the system's own work. */
  trigger: RunTrigger | null;
};
export type Row = {
  id: string;
  kind: string;
  space_id: string | null;
  status: string;
  title: string;
  input: string;
  output: string;
  profile_id: string | null;
  ai: string | null;
  parent_id: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  lane: string | null;
  not_before: string | null;
  quiet: number;
  trigger: string | null;
  user_id?: string | null;
};
/** A run on an endpoint ID (`ep-…`) also says which model that is, for showing. */
function withModelName<T extends { model?: string } | null>(ai: T): T {
  if (!ai?.model) return ai;
  const name = modelDisplayName(ai.model);
  return name === ai.model ? ai : { ...ai, modelName: name };
}
export const toRun = (r: Row): Run => ({
  id: r.id,
  kind: r.kind as RunKind,
  ...(r.kind === "front" ? { kindLabel: "前台回应" } : {}),
  spaceId: r.space_id,
  status: r.status as RunStatus,
  title: r.title,
  input: json(r.input, {}),
  output: json(r.output, {}),
  profileId: r.profile_id,
  ai: r.ai ? withModelName(json(r.ai, null)) : null,
  parentId: r.parent_id,
  error: r.error,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  lane: r.lane ?? null,
  quiet: !!r.quiet,
  trigger: r.trigger ? withFollowUp(json<RunTrigger | null>(r.trigger, null), { parentId: r.parent_id, input: json(r.input, {}) }) : null,
} as Run);

/** The run still waiting in a lane (for merging new messages into it), if any. */
export function queuedInLane(app: App, lane: string, kind: RunKind): Run | null {
  const r = one<Row>(app.db, "select * from runs where lane = ? and kind = ? and status = 'queued' order by created_at desc limit 1", lane, kind);
  return r ? toRun(r) : null;
}

export function runsInLane(app: App, lane: string) {
  return all<Row>(app.db, "select * from runs where lane = ? and status in ('queued','running') order by created_at", lane).map(toRun);
}

/** Who a run was started for (the owner when nobody else was recorded). */
export function runUser(app: App, id: string | null) {
  if (!id) return "owner";
  // Older children did not persist the inherited identity. Each step looks up a single primary key.
  return one<{ user_id: string }>(app.db, `with recursive lineage(id) as (
    values(?)
    union
    select case when r.kind='code' then coalesce(json_extract(r.input,'$.continueFrom'),r.parent_id) else r.parent_id end
    from lineage l join runs r on r.id=l.id where r.user_id is null
  ) select r.user_id from lineage l join runs r on r.id=l.id where r.user_id is not null limit 1`, id)?.user_id ?? "owner";
}

export function getRun(app: App, id: string): Run {
  const r = one<Row>(app.db, "select * from runs where id = ?", id);
  if (!r) throw new HttpError(404, `运行记录不存在：${id}`);
  return toRun(r);
}

export function reviewRounds(app: App, ids: string[], audience?: RunAudience) {
  const filter = audience && runPredicate(audience);
  const where = filter ? " and " + filter.sql : "";
  const params = filter?.params ?? [];
  const rows = all<Row>(app.db, "select * from runs where id in (select value from json_each(?))" + where, JSON.stringify(ids), ...params);
  const byId = new Map(rows.map(r => [r.id, toRun(r)]));
  const rounds = ids.flatMap(id => {
    const round = byId.get(id);
    if (!round && !audience) throw new HttpError(404, `运行记录不存在：${id}`);
    return round ? [round] : [];
  });
  type Child = { id: string; status: string; title: string };
  const children = new Map<string, Child[]>();
  for (const { parent_id, ...child } of all<Child & { parent_id: string }>(app.db,
    "select parent_id,id,status,title from runs where kind='review' and parent_id in (select value from json_each(?))" + where + " order by created_at",
    JSON.stringify([...byId.keys()]), ...params)) {
    if (!children.has(parent_id)) children.set(parent_id, []);
    children.get(parent_id)!.push(child);
  }
  return { rounds, children };
}

type RunFilter = { id?: string; kind?: string; exclude?: string; spaceId?: string; spaceIds?: string[]; status?: string; parentId?: string; includeQuiet?: boolean; q?: string; by?: string; via?: string; ai?: string; model?: string; visibleTo?: RunAudience; reviewAudience?: RunAudience };

/** The backend a run used: what it recorded, or the profile it was queued with (older runs). */
const RUN_PROFILE = "coalesce(json_extract(ai, '$.profile'), profile_id)";

/**
 * `kind` may list several, comma-separated; `agent:<name>` is one agent spec's runs, `role:<name>`
 * the runs a built-in role took part in. Any of them matches; `exclude` lists kinds left out (the run
 * page lists coding work on its own). `q` matches the title, the id or the
 * task. `by`: the person behind it (a trigger key, `user:<id>` / `lark:<open_id>` …; `name:<name>` is that person by name,
 * whichever app's id came with each run). `via`: how it came about (chat, mention, guest, rule…). `ai` / `model`:
 * the backend (AI profile) and model it ran on. `visibleTo`: someone other than the owner sees their own runs, and those whose every
 * readable space is in `spaces` (src/auth/permissions.ts canReadRun).
 */
function runWhere(opts: RunFilter) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.visibleTo) {
    const filter = runPredicate(opts.visibleTo);
    where.push(filter.sql);
    params.push(...filter.params);
  }
  if (opts.id) where.push("id = ?"), params.push(opts.id);
  const kinds = (opts.kind ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  if (kinds.length) {
    const any: string[] = [];
    for (const k of kinds) {
      if (k.startsWith("agent:")) any.push("(kind = 'agent' and json_extract(input, '$.spec') = ?)"), params.push(k.slice(6));
      else if (k.startsWith("role:")) any.push("instr(coalesce(roles, ''), ?) > 0"), params.push(`|${k.slice(5)}|`);
      else any.push("kind = ?"), params.push(k);
    }
    where.push(`(${any.join(" or ")})`);
  }
  const exclude = (opts.exclude ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  if (exclude.length) where.push(`kind not in (${exclude.map(() => "?").join(",")})`), params.push(...exclude);
  if (opts.spaceId) where.push("space_id = ?"), params.push(opts.spaceId);
  if (opts.spaceIds?.length) where.push(`space_id in (${opts.spaceIds.map(() => "?").join(",")})`), params.push(...opts.spaceIds);
  if (opts.status) where.push("status = ?"), params.push(opts.status);
  if (opts.by?.startsWith("name:")) where.push("trigger_by is not null and trigger_by != 'user:owner' and json_extract(trigger, '$.by.name') = ?"), params.push(opts.by.slice(5));
  else if (opts.by) where.push("trigger_by = ?"), params.push(opts.by);
  if (opts.via) where.push("json_extract(trigger, '$.via') = ?"), params.push(opts.via);
  if (opts.ai) where.push(`${RUN_PROFILE} = ?`), params.push(opts.ai);
  if (opts.model) where.push("json_extract(ai, '$.model') = ?"), params.push(opts.model);
  if (opts.parentId) where.push("parent_id = ?"), params.push(opts.parentId);
  const q = opts.q?.trim();
  // A run looked up by its exact id is shown even when it ended quietly.
  if (!opts.includeQuiet && !opts.parentId) where.push(q ? "(quiet = 0 or id = ?)" : "quiet = 0"), q && params.push(q);
  if (q) {
    const like = `%${q.replace(/[!%_]/g, (c) => `!${c}`)}%`;
    where.push("(id = ? or title like ? escape '!' or json_extract(input, '$.task') like ? escape '!')"), params.push(q, like, like);
  }
  return { sql: where.length ? `where ${where.join(" and ")}` : "", params };
}

/** `brief` leaves input and output empty: a list shows titles, and outputs can hold whole diffs. */
export function listRuns(app: App, opts: RunFilter & { limit?: number; offset?: number; brief?: boolean } = {}) {
  const w = runWhere(opts);
  const limit = Math.min(opts.limit ?? 100, 500);
  // Titles are short labels; a brief list keeps the head of the task for the hover hint.
  const cols = opts.brief
    ? "*, json_object('task', substr(coalesce(json_extract(input,'$.task'), json_extract(input,'$.text'), ''), 1, 600), 'wake', json_extract(input,'$.wake')) as input, case when json_extract(output,'$.steeredInto') is null then '{}' else json_object('steeredInto', json_extract(output,'$.steeredInto')) end as output"
    : "*";
  const review = opts.reviewAudience && runPredicate(opts.reviewAudience);
  const hidden = review ? `, (kind in ('code','review') and not ${review.sql}) hide_review` : "";
  return all<Row & { hide_review?:number }>(app.db, `select ${cols}${hidden} from runs ${w.sql} order by created_at desc limit ? offset ?`, ...(review?.params ?? []), ...w.params, limit, opts.offset ?? 0).map(row => row.hide_review ? { ...toRun(row), input:{}, output:{}, error:null } : toRun(row));
}

/** Backends and models of recent runs (the run page's “后端 / 模型” filter), the most used first. */
export function runAis(app: App, opts: { days?: number; visibleTo?: RunAudience } = {}) {
  const since = new Date(Date.now() - (opts.days ?? 30) * 86400_000).toISOString();
  const filter = opts.visibleTo && runPredicate(opts.visibleTo);
  const rows = all<{ profile: string; model: string | null; n: number }>(app.db,
    `select ${RUN_PROFILE} profile, json_extract(ai, '$.model') model, count(*) n from runs
      where created_at > ? and ${RUN_PROFILE} is not null ${filter ? `and ${filter.sql}` : ""} group by profile, model`,
    since, ...(filter?.params ?? []));
  const backends = new Map<string, { profile: string; runs: number; models: { model: string; runs: number }[] }>();
  for (const r of rows) {
    const b = backends.get(r.profile) ?? { profile: r.profile, runs: 0, models: [] };
    b.runs += r.n;
    if (r.model) b.models.push({ model: r.model, runs: r.n });
    backends.set(r.profile, b);
  }
  return [...backends.values()].sort((a, b) => b.runs - a.runs).map((b) => ({ ...b, models: b.models.sort((x, y) => y.runs - x.runs) }));
}

export function countRuns(app: App, opts: RunFilter = {}) {
  const w = runWhere(opts);
  return one<{ n: number }>(app.db, `select count(*) n from runs ${w.sql}`, ...w.params)?.n ?? 0;
}

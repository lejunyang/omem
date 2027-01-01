import { seqFilter, seqMap } from "../../../core/seq.ts";
import { runPredicate, type RunAudience } from "../../../kernel/identity/run-scope.ts";
import { preCheckOf, type PreCheck } from "../checks/pre-check.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { readProcess } from "../../../context/search/read-process.ts";
import { json, localStamp, now } from "../../../core/util.ts";
import { reqStatuses } from "../../../context/items/work/requirements.ts";
import { codeDesigns, type CodeDesignSummary } from "../extension-points.ts";
import { tourInfo, type TourInfo } from "../tour/mode.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";

/**
 * Coding work as the owner follows it (docs/v2/loops/coding/coding-work.md): one entry per delegation or branch
 * review — its first run and every later round — with where it stands, who it waits on, what comes
 * next, its item and requirements, and its branches. The run page's “编码” view lists these and opens
 * one; the requirements page opens the same view. Read from projected columns only (never patches,
 * check output or the run log), so a list of hundreds stays cheap.
 */

/** Who the work waits on: `owner` (an answer, a confirmation), `active` (running), `assistant`, `idle` (stopped, or nothing for days), `ended`. */
export type WorkGroup = "owner" | "active" | "assistant" | "idle" | "ended";
export type WorkStage = { key: string; text: string; cls: "" | "ok" | "warn" | "danger" | "accent"; group: WorkGroup };
/** What the page offers next; the page maps each to a button. */
export type WorkAction = "stop" | "retry" | "discard" | "confirm" | "apply" | "move" | "code-here" | "clean" | "branch";
export type WorkRepo = { space: string; branch: string | null; base: string | null; cutFrom: string | null; newBranch: boolean; pushedAt: string | null };
export type WorkRound = { id: string; round: number; status: string; title: string; verdict: string | null; createdAt: string; finishedAt: string | null };
/**
 * What the latest round is doing while it runs: the stage badge, the next step and the round's
 * activity all read it, so they never disagree. `checking`: the host runs the repositories' check
 * commands after the coder; `plan` / `review` / `lead`: the stage review (review-lead picks the checks,
 * the checks run, review-lead rules); `verify`: checks verify finished tasks after the coder.
 */
export type WorkPhase = "queued" | "design" | "coding" | "checking" | "verify" | "look" | "arbitrate" | "plan" | "review" | "lead" | "peer";
export type CodeWork = {
  rootId: string;
  latestId: string;
  title: string;
  spaceId: string | null;
  stage: WorkStage;
  /** The latest round's phase while it is queued or running; null otherwise. */
  phase: WorkPhase | null;
  /** The stage review under way in the latest round: how many checks it runs and how many have handed in. */
  review: { checks: number; done: number } | null;
  /** One line under the badge: what is going on now. */
  now: string;
  next: { text: string; actions: WorkAction[] };
  branchReview: boolean;
  /** Commits on work branches, confirmed by pushing (code-branch.ts); otherwise an older delegation applied as a patch. */
  branchWork: boolean;
  taskMode: boolean;
  rounds: number;
  /** Task-driven: the requirement's own tasks and the review fixes (done / counted), and who answers what is held up. */
  progress: { build: [number, number]; fix: [number, number]; owner: number; assistant: number; later: number } | null;
  /** Findings of the latest round the owner has not decided on (round-driven delegations and branch reviews). */
  open: number;
  item: { id: string; title: string } | null;
  /** The item it was done while working on, in another repository: background only (materials.ts workItem). */
  background: { id: string; title: string } | null;
  reqs: { id: string; title: string; kind: string }[];
  repos: WorkRepo[];
  /** The machine of an outside Agent that codes it (`omem tool --peer`). */
  peer: string | null;
  createdAt: string;
  updatedAt: string;
};
export type CodeWorkDetail = CodeWork & {
  task: string;
  roundList: WorkRound[];
  /** Feature points under the item's requirements, with their latest state (from a review split, later from tasks). */
  points: { id: string; title: string; status: string | null; at: string | null }[];
  /** Screenshots, recordings, reports handed in (agents/artifacts.ts). */
  artifacts: number;
  /** The check before coding (agents/pre-check.ts). */
  preCheck: PreCheck | null;
  tour: TourInfo;
  /** The design this work is based on (src/designs), if any. */
  design: CodeDesignSummary | null;
};

/** A work not touched for this long is shown as left aside (“搁着”), whoever it waits on. */
export const STALE_MS = 2 * 86400_000;

type RootRow = {
  id: string; space_id: string | null; user_id: string | null; status: string; title: string; created_at: string;
  task: string | null; item_id: string | null; context_item_id: string | null; repos: string | null; branches: string | null; from_branches: string | null; task_mode: number | null; peer: string | null;
  worktrees: string | null; applied_at: string | null; discarded_at: string | null; pushed: string | null; paused: string | null; until: number | null;
  settled: string | null; superseded: string | null;
  /** A branch review of someone else's change (code.ts isOthersReview): its findings are the author's to fix. */
  others: number | null;
};
export type RoundRow = { id: string; root: string; status: string; title: string; round: number | null; verdict: string | null; applied_at: string | null; discarded_at: string | null; stopped: string | null; stage: string | null; design_by: string | null; plan_checks: number | null; created_at: string; finished_at: string | null;
  space_id: string | null; repos: string | null; superseded: string | null;
  /** Queued again until a spent quota resets (code-stops.ts quotaPlan): when it tries next. */
  quota_until: string | null };

const ROOT_COLS = `id, space_id, user_id, status, title, created_at,
  substr(json_extract(input, '$.task'), 1, 4000) task, json_extract(input, '$.itemId') item_id, json_extract(input, '$.contextItemId') context_item_id, json_extract(input, '$.repos') repos,
  json_extract(input, '$.branches') branches, json_extract(input, '$.fromBranches') from_branches, json_extract(input, '$.taskMode') task_mode,
  json_extract(input, '$.peerCoder.caller') peer, json_extract(output, '$.worktrees') worktrees, json_extract(output, '$.appliedAt') applied_at,
  json_extract(output, '$.discardedAt') discarded_at, json_extract(output, '$.pushed') pushed, json_extract(output, '$.work.paused') paused, json_extract(output, '$.work.until') until,
  json_extract(output, '$.settled') settled, json_extract(output, '$.supersededBy') superseded,
  coalesce(json_extract(input, '$.othersWork'), json_extract(output, '$.othersWork')) others`;

export type WorkFilter = {
  /** Spaces the work belongs to: its own space or one of the repositories it changes. */
  spaces?: string[];
  /** Only these works (their first runs), e.g. the ones done for a requirement's items. */
  roots?: string[];
  q?: string;
  /** Ended work too (pushed, applied, discarded); otherwise only the latest few of them. */
  ended?: boolean;
  limit?: number;
  /** Someone other than the owner: their own work and the work in spaces they may read. */
  visibleTo?: RunAudience;
  /** Personal reports include the work done for this person, even when they can see more. */
  forUserId?: string;
  /** Only works a round of which was started or finished since then. */
  changedSince?: string;
};

function workPredicate(viewer: RunAudience) {
  const root = runPredicate(viewer);
  const round = runPredicate(viewer, "x");
  // Run IDs are strings. Drop the column's TEXT affinity so SQLite can seek runs_continue_from for each root.
  return { sql: `${root.sql} and not exists(select 1 from runs x where json_extract(x.input,'$.continueFrom')=+runs.id and not ${round.sql})`, params: [...root.params, ...round.params] };
}

type Query = { sql: string; params: (string | number)[] };
type RootSelection = { work: RootRow; id: Pick<RootRow, "id"> };

/**
 * The first runs of the works asked for. What it reads of each is in the run's whole output (54 MB for 530 works,
 * seconds from a cold disk): on the main thread only with `roots` or `changedSince`, which leave a few.
 */
async function rootsQuery(app: App, f: WorkFilter, select: keyof RootSelection = "work"): Promise<Query | null> {
  const where = ["kind = 'code'", "json_extract(input, '$.continueFrom') is null"];
  const params: (string | number)[] = [];
  if (f.forUserId) {
    where.push("coalesce(beneficiary_id,user_id,?)=?");
    params.push((await hostAccount(app)).userId, f.forUserId);
  }
  if (f.spaces?.length) {
    const marks = f.spaces.map(() => "?").join(",");
    where.push(`(space_id in (${marks}) or exists (select 1 from json_each(coalesce(json_extract(input, '$.repos'), '[]')) j where j.value in (${marks})))`);
    params.push(...f.spaces, ...f.spaces);
  }
  if (f.roots) {
    if (!f.roots.length) return null;
    where.push(`id in (${f.roots.map(() => "?").join(",")})`), params.push(...f.roots);
  }
  if (f.changedSince) {
    where.push("id in (select coalesce(json_extract(x.input, '$.continueFrom'), x.id) from runs x where x.kind = 'code' and (x.created_at >= ? or x.finished_at >= ?))");
    params.push(f.changedSince, f.changedSince);
  }
  if (f.visibleTo) {
    const filter = workPredicate(f.visibleTo);
    where.push(filter.sql);
    params.push(...filter.params);
  }
  const q = f.q?.trim();
  if (q) {
    const like = `%${q.replace(/[!%_]/g, (c) => `!${c}`)}%`;
    where.push(`(id = ? or title like ? escape '!' or json_extract(input, '$.task') like ? escape '!' or json_extract(output, '$.worktrees') like ? escape '!'
      or exists (select 1 from runs x where x.kind = 'code' and json_extract(x.input, '$.continueFrom') = runs.id and (x.id = ? or x.title like ? escape '!')))`);
    params.push(q, like, like, like, q, like);
  }
  return { sql: `select ${select === "id" ? "id" : ROOT_COLS} from runs where ${where.join(" and ")}`, params };
}

async function rootsOf<K extends keyof RootSelection = "work">(app: App, f: WorkFilter, select?: K) {
  const query = await rootsQuery(app, f, select);
  return query ? all<RootSelection[K]>(app.db, query.sql, ...query.params) : [];
}

/** Check links against the same all-round visibility rule without reading outputs or building work details. */
export async function visibleCodeWorkIds(app: App, roots: string[], visibleTo: RunAudience) {
  const visible = new Set<string>();
  for (let i = 0; i < roots.length; i += 200) {
    const rows = await rootsOf(app, { roots: roots.slice(i, i + 200), visibleTo }, "id");
    for (const row of rows) visible.add(row.id);
  }
  return visible;
}

/** On the main thread: for a few works (`roots`, `changedSince`). For the whole list see `readCodeWorks`. */
export async function listCodeWorks(app: App, f: WorkFilter & ({ roots: string[] } | { changedSince: string })): Promise<CodeWork[]> {
  const roots = await rootsOf(app, f);
  return shown(await buildWorks(app, roots, await roundsOf(app, roots.map((r) => r.id))), f);
}

/** The whole list, for a page someone waits for: what is in the runs' outputs is read in the read process. */
export async function readCodeWorks(app: App, f: WorkFilter = {}): Promise<CodeWork[]> {
  const read = <T>(query: Query | null) => query ? readProcess(app).request<T[]>({ op: "sql", stage: "code-works", ...query }, 30_000) : [];
  const roots = await read<RootRow>(await rootsQuery(app, f));
  const rounds = await roundsOf(app, roots.map((r) => r.id), read<RoundRow>);
  // Two reads a moment apart: a work deleted in between has no rounds left.
  const there = new Set(rounds.map((r) => r.root));
  return shown(await buildWorks(app, roots.filter((r) => there.has(r.id)), rounds), f);
}

function shown(all: CodeWork[], f: WorkFilter) {
  const works = all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  const ended = works.filter((w) => w.stage.group === "ended");
  const rest = works.filter((w) => w.stage.group !== "ended");
  return [...rest, ...(f.ended ? ended : ended.slice(0, 10))].slice(0, Math.min(f.limit ?? 300, 500));
}

/** The work a run belongs to (any of its rounds), with its rounds, task and requirement points. */
export async function codeWork(app: App, runId: string, visibleTo?: WorkFilter["visibleTo"]): Promise<CodeWorkDetail | null> {
  const r = (await all<{ root: string }>(app.db, "select coalesce(json_extract(input, '$.continueFrom'), id) root from runs where id = ? and kind = 'code'", runId))[0];
  if (!r) return null;
  const [root] = await rootsOf(app, { roots: [r.root], visibleTo });
  if (!root) return null;
  const rounds = await roundsOf(app, [root.id]);
  const [work] = await buildWorks(app, [root], rounds);
  const roundList = rounds.map((x, i) => ({ id: x.id, round: x.round ?? i + 1, status: x.status, title: x.title, verdict: x.verdict, createdAt: x.created_at, finishedAt: x.finished_at }));
  const artifacts = (await all<{ n: number }>(app.db, "select count(*) n from run_artifacts where work_id = ?", root.id))[0]?.n ?? 0;
  const design = await codeDesigns().detail(app, root.id);
  return { ...work, task: root.task ?? "", roundList, points: await featurePoints(app, work.reqs.map((n) => n.id)), artifacts, preCheck: await preCheckOf(app, root.id), design, tour: await tourInfo(app, await getRun(app, root.id)) };
}

/** Cleanup needs every delegation. A single latest-round lookup needs only one row. */
export async function roundsOf(app: App, selection: string[] | null | { latestOf: string }, read?: (query: Query) => RoundRow[] | Promise<RoundRow[]>): Promise<RoundRow[]> {
  const latest = selection !== null && !Array.isArray(selection);
  const roots = latest ? [selection.latestOf] : selection;
  if (roots && !roots.length) return [];
  const marks = roots?.map(() => "?").join(",");
  // Keep the primary key and runs_continue_from index usable for a small selection.
  const scope = roots ? `and (id in (${marks}) or json_extract(input, '$.continueFrom') in (${marks}))` : "";
  // IDs within a millisecond have random suffixes. The root comes first, then the numbered
  // rounds. For older unnumbered rounds and repeated numbers, keep insertion order.
  const direction = latest ? "desc" : "asc";
  const sql = `select id, coalesce(json_extract(input, '$.continueFrom'), id) root, status, title, cast(json_extract(input, '$.round') as integer) round,
      space_id, json_extract(input, '$.repos') repos, json_extract(output, '$.supersededBy') superseded,
      json_extract(output, '$.verdict') verdict, json_extract(output, '$.appliedAt') applied_at, json_extract(output, '$.discardedAt') discarded_at,
      coalesce(json_extract(output, '$.stoppedByOwner'),json_extract(output, '$.stoppedBySupervisor')) stopped, json_extract(output, '$.reviewStage') stage, json_extract(output, '$.designWait.by') design_by,
      json_array_length(json_extract(output, '$.reviewPlan.checks')) plan_checks, created_at, finished_at,
      case when status = 'queued' and not_before > ? then json_extract(output, '$.quotaWait.until') end quota_until
    from runs where kind = 'code' ${scope}
    order by created_at ${direction}, case when json_extract(input, '$.continueFrom') is null then 0
      else coalesce(cast(json_extract(input, '$.round') as integer), 1) end ${direction}, rowid ${direction}${latest ? " limit 1" : ""}`;
  const params = [now(), ...(roots ?? []), ...(roots ?? [])];
  return read ? read({ sql, params }) : all<RoundRow>(app.db, sql, ...params);
}

async function buildWorks(app: App, roots: RootRow[], roundRows: RoundRow[]): Promise<CodeWork[]> {
  if (!roots.length) return [];
  const ids = roots.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const rounds = new Map<string, RoundRow[]>(ids.map((id) => [id, []]));
  for (const x of roundRows) rounds.get(x.root)?.push(x);
  const latest = [...rounds.values()].map((l) => l.at(-1)!.id);
  const lastMarks = latest.map(() => "?").join(",");
  const reviewing = new Set((await all<{ parent_id: string }>(app.db, `select distinct parent_id from runs where kind = 'review' and status in ('queued', 'running') and parent_id in (${lastMarks})`, ...latest)).map((x) => x.parent_id));
  // Rounds running now (a handful at most): whether the host is running the check commands, and how
  // many checks of a stage review have handed in.
  const runningRounds = [...rounds.values()].map((l) => l.at(-1)!).filter((x) => x.status === "running");
  const checking = new Set((await seqFilter(runningRounds.filter((x) => !x.stage), async (x) => {
    const last = (await all<{ type: string }>(app.db, `select type from run_events where run_id = ? and (type = 'check' or (type = 'status' and json_extract(data, '$.text') like '运行检查%')) order by seq desc limit 1`, x.id))[0];
    return last?.type === "status";
  })).map((x) => x.id));
  const handedIn = new Map(await seqMap(runningRounds.filter((x) => x.plan_checks), async (x) => [x.id, (await all<{ n: number }>(app.db, "select count(*) n from reviews where code_run_id = ? and round = ?", x.id, x.round ?? 1))[0]?.n ?? 0]));
  const open = new Map((await all<{ id: string; n: number }>(app.db, `select r.code_run_id id, count(*) n from review_findings f join reviews r on r.id = f.review_id
    where r.code_run_id in (${lastMarks}) and f.state in ('open', 'accepted') and f.severity != 'nit' and f.decision is null group by r.code_run_id`, ...latest)).map((x) => [x.id, x.n]));
  const tasks = new Map<string, { kind: string; state: string; later: number; n: number }[]>();
  for (const t of await all<{ work_id: string; kind: string; state: string; later: number | null; n: number }>(app.db, `select work_id, kind, state, coalesce(json_extract(origin, '$.later'), 0) later, count(*) n
    from code_tasks where work_id in (${marks}) group by work_id, kind, state, later`, ...ids)) {
    if (!tasks.has(t.work_id)) tasks.set(t.work_id, []);
    tasks.get(t.work_id)!.push({ kind: t.kind, state: t.state, later: Number(t.later) ? 1 : 0, n: t.n });
  }
  const itemIds = [...new Set(roots.map((r) => r.item_id).filter((x): x is string => !!x))];
  const titled = [...new Set([...itemIds, ...roots.map((r) => r.context_item_id).filter((x): x is string => !!x)])];
  const items = new Map(titled.length ? (await all<{ id: string; title: string }>(app.db, `select id, title from items where id in (${titled.map(() => "?").join(",")})`, ...titled)).map((x) => [x.id, x]) : []);
  const reqs = new Map<string, { id: string; title: string; kind: string }[]>();
  if (itemIds.length)
    for (const m of await all<{ item_id: string; id: string; title: string; kind: string }>(app.db, `select m.item_id, n.id, n.title, n.kind from item_materials m join req_nodes n on n.id = m.ref
      where m.kind = 'req' and n.status = 'active' and m.item_id in (${itemIds.map(() => "?").join(",")}) order by m.id`, ...itemIds)) {
      if (!reqs.has(m.item_id)) reqs.set(m.item_id, []);
      reqs.get(m.item_id)!.push({ id: m.id, title: m.title, kind: m.kind });
    }
  const nowMs = Date.now();
  return roots.map((root) => {
    const list = rounds.get(root.id)!;
    const last = list.at(-1)!;
    const repos = reposOf(root);
    const progress = progressOf(tasks.get(root.id));
    const branchReview = !!root.branches;
    const branchWork = !branchReview && json<{ commits?: boolean }[]>(root.worktrees, []).some((w) => w.commits);
    const updatedAt = list.reduce((t, x) => [t, x.created_at, x.finished_at ?? ""].reduce((a, b) => (a > b ? a : b)), root.created_at);
    const work: CodeWork = {
      rootId: root.id, latestId: last.id, title: root.title, spaceId: root.space_id, stage: { key: "", text: "", cls: "", group: "idle" }, phase: null, review: null, now: "", next: { text: "", actions: [] },
      branchReview, branchWork, taskMode: !!root.task_mode, rounds: list.length, progress, open: open.get(last.id) ?? 0,
      item: root.item_id ? items.get(root.item_id) ?? null : null, background: root.context_item_id ? items.get(root.context_item_id) ?? null : null, reqs: root.item_id ? reqs.get(root.item_id) ?? [] : [], repos, peer: root.peer, createdAt: root.created_at, updatedAt,
    };
    if (last.plan_checks && handedIn.has(last.id) && ["plan", "checks", "lead"].includes(last.stage ?? "")) work.review = { checks: last.plan_checks, done: Math.min(handedIn.get(last.id)!, last.plan_checks) };
    describe(work, root, list, reviewing.has(last.id), nowMs - Date.parse(updatedAt), checking.has(last.id), last.quota_until ? localStamp(last.quota_until, app.config.timezone, { short: true }) : "");
    return work;
  });
}

function reposOf(root: RootRow): WorkRepo[] {
  const pushed = json<{ space: string; at: string }[]>(root.pushed, []);
  const at = (space: string) => pushed.filter((p) => p.space === space).at(-1)?.at ?? null;
  if (root.branches) {
    return Object.entries(json<Record<string, { branch: string; base?: string }>>(root.branches, {})).map(([space, b]) => ({ space, branch: b.branch, base: b.base ?? null, cutFrom: null, newBranch: false, pushedAt: null }));
  }
  const wts = json<{ space: string; branch?: string; targetBranch?: string | null; cutFrom?: string; base?: string; newBranch?: boolean; commits?: boolean }[]>(root.worktrees, []);
  if (wts.length) return wts.map((w) => ({ space: w.space, branch: w.targetBranch ?? w.branch ?? null, base: w.base ?? null, cutFrom: w.cutFrom ?? null, newBranch: !!w.newBranch, pushedAt: at(w.space) }));
  // Not started yet: the repositories it is for, and the branch it was asked to continue.
  const from = json<Record<string, string>>(root.from_branches, {});
  return json<string[]>(root.repos, []).map((space) => ({ space, branch: from[space] ?? null, base: null, cutFrom: null, newBranch: false, pushedAt: null }));
}

function progressOf(rows?: { kind: string; state: string; later: number; n: number }[]): CodeWork["progress"] {
  if (!rows?.length) return null;
  const p = { build: [0, 0] as [number, number], fix: [0, 0] as [number, number], owner: 0, assistant: 0, later: 0 };
  for (const r of rows) {
    const side = r.kind === "fix" ? p.fix : p.build;
    if (r.state === "owner") p.owner += r.n;
    if (r.state === "assistant") p.assistant += r.n;
    if (r.state === "wontdo" && r.later) p.later += r.n;
    // Dropped and reverted tasks are not part of what is left to do.
    if (r.state === "wontdo" || r.state === "reverted") continue;
    side[1] += r.n;
    if (r.state === "done") side[0] += r.n;
  }
  return p;
}

const PAUSED: Record<string, string> = { budget: "暂停：自动推进的轮数用完了", owner: "你暂停了", paused: "已暂停", "not-converging": "暂停：修改没有收敛", polishing: "暂停：需求早已做完，评审还在一轮轮提问题" };

/** Stage, the line under it and the next step, from the latest round and the tasks. */
/** The phase of a round that is queued or running, from what it recorded (code-loop.ts, review-chain.ts). */
export function roundPhase(status: string, stage: string | null, checking = false): WorkPhase | null {
  if (status === "queued") return "queued";
  if (status !== "running") return null;
  if (stage === "checks") return "review";
  if (stage && ["design", "verify", "look", "arbitrate", "plan", "lead", "peer"].includes(stage)) return stage as WorkPhase;
  return checking ? "checking" : "coding";
}
const PHASE_TEXT: Record<WorkPhase, string> = { queued: "排队中", design: "写方案中", coding: "编码中", checking: "宿主检查中", verify: "逐项验证中", look: "等复看做完", arbitrate: "裁决异议中", plan: "阶段评审中", review: "阶段评审中", lead: "阶段评审中", peer: "等外部评审" };

const OTHERS_NEXT = "把结论转给作者，由作者改；作者改完可以在这里复审。看完就清理评审工作区。";

function describe(w: CodeWork, root: RootRow, list: RoundRow[], reviewing: boolean, idleMs: number, checking = false, quotaBack = "") {
  const last = list.at(-1)!;
  const set = (key: string, text: string, cls: WorkStage["cls"], group: WorkGroup, now: string, next: string, actions: WorkAction[] = []) => {
    w.stage = { key, text, cls, group };
    w.now = now;
    w.next = { text: next, actions };
  };
  // “第 3 轮：修改项 T4、T6”; the first round carries the work's own title, said already.
  const what = last.title === root.title ? "" : last.title.replace(/^交办第 \d+ 轮：/, "");
  const round = `第 ${list.length} 轮`;
  const branches = w.repos.filter((r) => r.branch).map((r) => r.branch!);
  const branchText = [...new Set(branches)].join("、") || "工作分支";
  const p = w.progress;
  const applied = root.applied_at ?? list.find((x) => x.applied_at)?.applied_at;
  const discarded = root.discarded_at ?? list.find((x) => x.discarded_at)?.discarded_at;
  if (root.superseded) return set("ended", "由新交办接着做", "", "ended", `${round}后，同一分支上的交办 ${root.superseded} 接着做了`, "已结束。没做完的项在新的交办里接着看。");
  if (applied) {
    const text = w.branchReview ? "已清理" : w.branchWork ? "已推送" : "已应用";
    return set("ended", text, "ok", "ended", root.settled === "pushed-outside" ? `你在 omem 外推送了这条分支，共 ${list.length} 轮` : `${text}，共 ${list.length} 轮`, w.branchReview ? "评审结束。要按意见修改，在这条分支上交办。" : `已结束。要接着改，在同一分支（${branchText}）上新交办，之前留下的项会接上。`);
  }
  if (discarded) return set("ended", w.branchReview ? "已清理" : "已丢弃", "", "ended", `${round}后丢弃`, "已结束。");
  // Its round is back in the queue until a spent quota resets: nothing for the owner to do, and nothing running.
  if (last.status === "queued" && quotaBack && !w.branchReview) {
    w.phase = "queued";
    return set("quota-wait", "等额度恢复", "warn", "active", `${round}${what ? `：${what}` : ""}，AI 额度用完，${quotaBack} 接着做`, "到时自己接着上次的进度做，不用管。账号补了额度或想换一个 AI 时，可以现在就接着做；有补充也可以先写下。", ["retry", "stop"]);
  }
  if (last.status === "queued" || last.status === "running") {
    const phase = roundPhase(last.status, last.stage, checking)!;
    w.phase = phase;
    const text = phase !== "queued" && w.branchReview ? "评审中" : PHASE_TEXT[phase];
    const r = w.review;
    const next = w.branchReview ? "评审完成后在这里看结论。"
      : phase === "queued" ? "排上后开始编码；有补充可以先写下，开始时一起交给它。"
      : phase === "checking" ? "宿主在跑仓库的检查命令，跑完交给评审；不想等可以停下这一轮。"
      : phase === "verify" ? "评审项在逐项验证这一轮做完的修改项，没解决的交回编码 Agent。"
      : phase === "look" ? "另一个模型在复看上一次评审的改动，做完再接着评审。"
      : phase === "arbitrate" ? "评审负责人在裁决编码 Agent 不同意的问题。"
      : phase === "plan" ? "评审负责人在定这次评审看什么，定好后各评审项一起开始。"
      : phase === "review" ? `阶段评审在进行${r ? `：${r.checks} 个评审项，已完成 ${r.done} 个` : ""}；都做完后评审负责人汇总，要改的变成修改项。`
      : phase === "lead" ? "各评审项已交，评审负责人在汇总问题，要改的变成修改项。"
      : phase === "design" ? "在写方案，写好后请你确认。"
      : "编码 Agent 在做这一轮；有补充可以直接写给它，或者停下这一轮。";
    return set("running", text, "accent", "active", `${round}${what ? `：${what}` : ""}`, next, w.branchReview ? [] : ["stop"]);
  }
  if (reviewing) return set("reviewing", "评审中", "accent", "active", `${round}的改动在评审`, "评审完成后自动接着做。");
  if (last.verdict === "awaiting-peer" || last.verdict === "awaiting-peer-code") {
    const who = w.peer ? `设备 ${w.peer} 的外部 Agent` : "外部 Agent";
    return set("peer", `等${last.verdict === "awaiting-peer" ? "外部评审" : "外部编码"}`, "accent", "active", `等${who}${last.verdict === "awaiting-peer" ? "评审" : "编码"}`, `等${who}做完；不想等可以改用这台机器的 AI。`, last.verdict === "awaiting-peer-code" ? ["code-here", "discard"] : ["discard"]);
  }
  // Waiting on someone: the owner first, then the assistant; nothing for days counts as left aside.
  const waiting = (key: string, text: string, cls: WorkStage["cls"], group: WorkGroup, now: string, next: string, actions: WorkAction[] = []) => {
    const days = Math.floor(idleMs / 86400_000);
    if (idleMs > STALE_MS) return set(key, `${text} · ${days} 天没动`, cls, "idle", now, next, actions);
    set(key, text, cls, group, now, next, actions);
  };
  // Stopped by the owner: that says more than a question still open from the round they stopped.
  if (last.status === "cancelled" && last.stopped)
    return set("stopped", "你停下的", "", "idle", `${round}：${last.stopped}${p?.owner ? `（还有 ${p.owner} 项等你决定）` : ""}`, "接着做就重试这一轮（接着上次的进度）；不要了就丢弃。", ["retry", "discard"]);
  if (last.status !== "cancelled" && last.verdict === "awaiting-review") return waiting("review-incomplete", "点名评审未完成", "warn", "owner", "还有你点名的评审项没查完",
    last.status === "failed" ? "还没有评审结论，请在卡片上重试。" : "在评审卡上补审。有其他项已提交时，也可放行本轮缺项后再汇总。",
    w.branchReview ? ["clean"] : ["discard"]);
  if (p?.owner) return waiting("owner-tasks", `等你决定 ${p.owner} 项`, "warn", "owner", "其他项照常推进", "回答“概览”里等你决定的问题，回答后马上排下一轮。");
  if (last.verdict === "sync-conflict") return waiting("sync", "同步有冲突", "warn", "owner", "Git 同步停在冲突上", "在“分支”里继续或放弃这次同步。", ["branch"]);
  if (last.status === "failed") return waiting("failed", "这一轮失败了", "danger", "owner", `${round}失败`, "重试会接着上次的进度做；不要了就丢弃。", ["retry", "discard"]);
  if (last.status === "cancelled") {
    const by = last.stopped ? "你停下的" : "被停下了";
    return set("stopped", by, "", "idle", `${round}${last.stopped ? `：${last.stopped}` : "被停下"}`, "接着做就重试这一轮（接着上次的进度）；不要了就丢弃。", ["retry", "discard"]);
  }
  if (p?.assistant || last.verdict === "awaiting-assistant") return waiting("assistant", "助手在处理", "accent", "assistant", `${p?.assistant ?? 0} 项交给了发起交办的助手`, "助手处理完会接着做；你也可以直接在“概览”里回答。");
  if (root.paused) return waiting("paused", PAUSED[root.paused] ?? "已暂停", "warn", "owner", round, "在“概览”里点“继续”再推进一份预算；剩下的项不做了也可以在那里放下。");
  if (last.verdict === "approved") {
    if (w.branchReview && root.others) return w.open
      ? waiting("review-open", `${w.open} 个问题给作者`, "warn", "owner", "评审完成（别人的分支，只出结论）", OTHERS_NEXT, ["clean"])
      : waiting("review-ok", "评审通过", "ok", "owner", "评审完成，没有要改的", "把结论告诉作者；看完就清理评审工作区。", ["clean"]);
    if (w.branchReview) return w.open
      ? waiting("review-open", `${w.open} 个问题待定`, "warn", "owner", "评审完成", "在“概览”里挑要改的问题，“开始修改”会在这条分支上交办。", ["clean"])
      : waiting("review-ok", "评审通过", "ok", "owner", "评审完成，没有要改的", "不用改就清理评审工作区。", ["clean"]);
    return w.branchWork
      ? waiting("done", "完成，等你确认", "ok", "owner", "最近一次评审没有要改的问题", `确认后把 ${branchText} 推送到 origin，归还工作区；合进主干在代码平台上发合并请求。`, ["confirm", "discard"])
      : waiting("done", "完成，等你应用", "ok", "owner", "评审通过", "应用到原分支（写成未提交的修改），目标分支有新提交时先移到它的最新提交。", ["apply", "move", "discard"]);
  }
  if (last.verdict === "changes-requested" && w.branchReview && root.others) return waiting("findings", w.open ? `${w.open} 个问题给作者` : "要作者修改", "warn", "owner", "评审要求修改（别人的分支，只出结论）", OTHERS_NEXT, ["clean"]);
  if (last.verdict === "changes-requested") return waiting("findings", w.open ? `${w.open} 个问题待定` : "等你决定要改的问题", "warn", "owner", "评审要求修改", "在“概览”里决定要改的问题，开始修改后接着做。", w.branchReview ? ["clean"] : ["discard"]);
  if (last.verdict === "awaiting-design") return last.design_by === "assistant"
    ? waiting("design", "助手在确认方案", "accent", "assistant", "方案写好了，设置为由发起交办的助手确认", "助手确认后开始编码；你也可以在“方案”里自己确认。")
    : waiting("design", "等你确认方案", "warn", "owner", "方案写好了，等你确认", "在“方案”里通过、提意见或换个思路；不要方案就说“直接改”，按现在的样子开始编码。", ["discard"]);
  if (last.verdict === "awaiting-plan") return waiting("plan", "确认评审计划", "warn", "owner", "编码完成，评审计划等你确认", "在“概览”里确认或调整评审计划。");
  if (last.verdict === "no-changes") return waiting("no-changes", "没有改动", "warn", "owner", `${round}没有产生改动`, "补充要求接着做，或者丢弃。", ["discard"]);
  set("stalled", "停住了", "", "idle", `${round}结束后没有接着排`, "重试最后一轮接着做，或者丢弃。", ["retry", "discard"]);
}

/** The feature points under the requirement nodes an item is about, with their latest state. */
async function featurePoints(app: App, roots: string[]) {
  if (!roots.length) return [];
  const marks = roots.map(() => "?").join(",");
  const nodes = await all<{ id: string; title: string; kind: string }>(app.db, `with recursive sub(id) as (select id from req_nodes where id in (${marks}) union select n.id from req_nodes n join sub on n.parent_id = sub.id where n.status = 'active')
    select n.id, n.title, n.kind from req_nodes n join sub on sub.id = n.id where n.kind = 'feature' and n.status = 'active' order by n.seq, n.created_at limit 80`, ...roots);
  const states = await reqStatuses(app, nodes.map((n) => n.id));
  return nodes.map((n) => ({ id: n.id, title: n.title, status: states.get(n.id)?.status ?? null, at: states.get(n.id)?.at ?? null }));
}

import { seqFlatMap } from "../../core/seq.ts";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { archivedDays, archivedLines, archiveFile, writeArchive } from "../search/search-archive.ts";
import { reindexUses } from "../search/uses/uses.ts";
import { upsertSource } from "../sources/store.ts";
import { onlyAbout } from "./cited.ts";
import type { Hold } from "./held.ts";
import { blankStored, REMOVED, type Passages } from "./passages.ts";
import { incomingFiles } from "./incoming-files.ts";
import { WORLD_DIRS, worldsPage } from "./worlds.ts";

/**
 * Going through what was recorded along the way (what a run read and said, what a judgement was shown, a card, a
 * notification) for pieces of what was deleted. A page of rows at a time, each in a transaction with where it got to
 * (`erasures.sweep`), so that it goes on after a restart and never holds the main thread for long.
 *
 * Whose a row is decides how it is read. Of the people the material belonged to: any passage of it. Of a run known to
 * have read it: short ones too. Of nobody said: only what nobody else has a copy of. Someone else's is left alone.
 */
type Trace = {
  table: string; key: string[]; text: string[];
  /** SQL for whose it is, and the column with its run. */
  user?: string; run?: string;
  /** When it was written: earlier than the material, it cannot have any of it. */
  at?: string;
  /** What stands for the whole column when any of it was found: an excerpt made for this one record. */
  whole?: boolean;
};
const TRACES: Trace[] = [
  { table: "decisions", key: ["id"], text: ["material"], run: "ref", at: "at", whole: true },
  { table: "messages", key: ["id"], text: ["text", "meta"], user: "(select c.user_id from conversations c where c.id = t.conversation_id)", run: "run_id", at: "created_at" },
  { table: "conversations", key: ["id"], text: ["title", "summary"], user: "t.user_id", at: "updated_at" },
  { table: "notifications", key: ["id"], text: ["title", "body", "context"], user: "t.user_id", at: "at" },
  { table: "asks", key: ["id"], text: ["question", "options", "args", "context", "answer", "result", "value", "draft"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "proposals", key: ["kind", "id"], text: ["title", "change", "evidence", "decision"], at: "created_at" },
  // A rule written another way after it was judged wrong says of which messages (adapters/channels/lark/personal/misjudged.ts).
  { table: "capture_rules", key: ["id"], text: ["conditions"], user: "t.user_id", at: "updated_at" },
  { table: "shares", key: ["id"], text: ["title", "items"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "source_moves", key: ["id"], text: ["reason", "detail"], at: "at" },
  { table: "item_events", key: ["id"], text: ["text"], user: "(select i.user_id from items i where i.id = t.item_id)", run: "run_id", at: "at" },
  { table: "item_checks", key: ["item_id"], text: ["findings"], at: "checked_at" },
  { table: "item_chat_follow", key: ["item_id", "chat_id"], text: ["clues", "evidence"], at: "updated_at" },
  { table: "item_change_steps", key: ["id"], text: ["step", "done_when", "waiting_for", "result"], run: "run_id", at: "updated_at" },
  { table: "item_stage_log", key: ["id"], text: ["note", "event"], run: "run_id", at: "at" },
  { table: "memory_rejections", key: ["id"], text: ["content"], run: "run_id", at: "at" },
  { table: "shadow_writes", key: ["id"], text: ["args"], run: "run_id", at: "at" },
  { table: "search_log", key: ["id"], text: ["query"], user: "t.user_id", run: "run_id", at: "at" },
  { table: "search_uses", key: ["id"], text: ["text"], user: "t.user_id", run: "run_id", at: "at" },
  { table: "distill_leads", key: ["id"], text: ["object", "note", "outcome"], run: "run_id", at: "created_at" },
  { table: "data_queries", key: ["id"], text: ["question", "definition", "result"], run: "run_id", at: "at" },
  { table: "profile_proposals", key: ["id"], text: ["title", "body", "reason"], run: "run_id", at: "created_at" },
  { table: "page_corrections", key: ["id"], text: ["wrong", "right"], at: "at" },
  { table: "quality_audits", key: ["id"], text: ["findings", "why"], run: "audit_run", at: "at" },
  { table: "reply_samples", key: ["id"], text: ["ask", "what", "draft", "final", "reason", "owner_reply", "note", "checked"], run: "id", at: "created_at" },
  { table: "reply_tasks", key: ["id"], text: ["title", "topics", "note"], run: "run_id", at: "updated_at" },
  { table: "reply_outcomes", key: ["run_id"], text: ["evidence", "revised_why", "checked_why", "missing"], run: "run_id", at: "at" },
  { table: "rule_firings", key: ["id"], text: ["summary", "reason", "results"], at: "at" },
  { table: "handled_messages", key: ["channel", "message_id"], text: ["reason"], run: "run_id", at: "at" },
  { table: "situation_instances", key: ["id"], text: ["title", "current", "summary", "guest"], user: "t.user_id" },
  { table: "situation_marks", key: ["seq"], text: ["data"], run: "run_id", at: "at" },
  { table: "situation_feedback", key: ["seq"], text: ["text"], run: "run_id" },
  { table: "listen_problems", key: ["id"], text: ["title", "known", "awaiting", "done_when", "conclusion"], run: "run_id", at: "updated_at" },
  { table: "long_tasks", key: ["id"], text: ["goal", "brief", "supplements", "notes"], user: "t.user_id", at: "updated_at" },
  { table: "agent_work_tasks", key: ["id"], text: ["title", "goal", "accept", "report", "verdict", "attempts"], run: "run_id", at: "updated_at" },
  { table: "pair_looks", key: ["id"], text: ["signals", "text", "suggestion", "basis"], run: "run_id", at: "at" },
  { table: "pair_checks", key: ["id"], text: ["gap", "basis"], run: "run_id", at: "at" },
  { table: "pair_notes", key: ["id"], text: ["why"], run: "run_id", at: "at" },
  { table: "output_checks", key: ["id"], text: ["text", "revised", "problems", "revised_problems"], run: "run_id", at: "at" },
  { table: "card_interactions", key: ["id"], text: ["payload"], run: "run_id", at: "created_at" },
  { table: "ui_pages", key: ["id", "version"], text: ["title", "html"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "ui_views", key: ["id"], text: ["title", "components"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "plugin_events", key: ["seq"], text: ["body"], user: "t.user_id", at: "at" },
  { table: "plugin_blocks", key: ["id"], text: ["data", "answers", "result"], user: "t.user_id", run: "run_id", at: "updated_at" },
  { table: "eval_cases", key: ["id"], text: ["title", "question", "context", "original", "reference", "rubric", "materials", "turns"], user: "t.user_id", run: "base_run_id", at: "updated_at" },
  { table: "eval_leads", key: ["id"], text: ["question", "gap", "note"], user: "t.user_id", run: "run_id", at: "updated_at" },
  { table: "eval_expectations", key: ["id"], text: ["body", "note", "family", "evidence"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "eval_cohorts", key: ["id"], text: ["name"], user: "t.user_id", at: "created_at" },
  { table: "eval_results", key: ["id"], text: ["answer", "points", "misses"], run: "run_id", at: "at" },
  { table: "replays", key: ["id"], text: ["checks", "verdict"], run: "base_run_id", at: "at" },
  { table: "web_research_tasks", key: ["id"], text: ["question"], user: "t.user_id", run: "run_id", at: "created_at" },
  { table: "fed_outbox", key: ["id"], text: ["args"], run: "run_id", at: "created_at" },
  { table: "incidents", key: ["id"], text: ["message", "detail"], user: "t.user_id", run: "run_id", at: "last_at" },
  { table: "kv", key: ["key"], text: ["value"] },
  // The reminders on a requirement (items/tracking/signals/): what they go by may repeat a blocker noted from anyone's chat, so nobody's is said. The next round works them out again from what is left.
  { table: "item_signals", key: ["item_id"], text: ["signals", "judged"], at: "updated_at" },
  { table: "signal_feedback", key: ["id"], text: ["facts"], at: "at" },
  { table: "flow_objects", key: ["id"], text: ["signals"], at: "updated_at" },
  // What a ticket was agreed to say (loops/flows/requests/tickets.ts), out of what its requester told the assistant.
  { table: "item_tickets", key: ["item_id", "kind"], text: ["fields"], user: "t.user_id", run: "run_id", at: "updated_at" },
  // A milestone's name (items/tracking/plan/) may come from the requirement a breakdown was read out of.
  { table: "item_milestones", key: ["id"], text: ["name"], user: "(select i.user_id from items i where i.id = t.item_id)", at: "created_at" },
  // What went (or waits to go) into a group (items/tracking/push/): a nudge may tell a blocker noted from a chat.
  { table: "team_posts", key: ["id"], text: ["items", "why", "text", "snapshot"], at: "created_at" },
  // What a watched script printed (loops/supervise/script-checks.ts), as in the run that watched it.
  { table: "script_checks", key: ["id"], text: ["output"], user: "t.user_id", run: "run_id", at: "at" },
];

/** Where a sweep has got to. `step`: 0 the runs, then TRACES in order, then the transcripts, the search records put aside, the frozen worlds, the files. */
export type Sweep = { step: number; after: SQLInputValue[] | null; since: string; found: Record<string, number> };
export const newSweep = (since: string, found: Record<string, number> = {}): Sweep => ({ step: 0, after: null, since, found });

export type SweepContext = {
  erasureId: string; hold: Hold; all: Passages; sole: Passages;
  /** Whose the materials were; null: a team's, so anyone's records may have them. */
  people: ReadonlySet<string> | null;
  /** The materials, by id; true: deleted whole. */
  sources: ReadonlyMap<string, boolean>;
  related: Set<string>;
};

/** Few at a time: a run's events can be megabytes. */
const RUNS = 5, ROWS = 100;
/** One page. Returns null when there is nothing left to go through. */
export async function sweepPage(app: App, c: SweepContext, s: Sweep): Promise<Sweep | null> {
  const next = await withinTx(app.db, async () => {
    const to = s.step === 0 ? await runsPage(app, c, s) : s.step <= TRACES.length ? await tablePage(app, c, s, TRACES[s.step - 1])
      : s.step === TRACES.length + 1 ? await transcriptsPage(app, c, s) : s.step === TRACES.length + 2 ? await archivePage(app, c, s) : s.step === TRACES.length + 3 ? await frozenPage(app, c, s) : null;
    if (to) await run(app.db, "update erasures set sweep = ?, updated_at = ? where id = ?", JSON.stringify(to), now(), c.erasureId);
    return to;
  });
  if (!next) await sweepFiles(app, c, s);
  return next;
}
const onward = (s: Sweep, after: SQLInputValue[] | null): Sweep => ({ ...s, step: after ? s.step : s.step + 1, after });
const count = (s: Sweep, table: string) => { s.found[table] = (s.found[table] ?? 0) + 1; };

/** Whether a text names one of the materials by id. */
function names(c: SweepContext, text: string) {
  for (const m of text.matchAll(/\bs[0-9a-z]{19}\b|\bsrc:([A-Za-z0-9_-]+)/g)) if (c.sources.has(m[1] ?? m[0])) return true;
  return false;
}
type RunRow = { id: string; user_id: string | null; title: string | null; input: string | null; output: string | null; error: string | null; parent_id: string | null; created_at: string };

async function runsPage(app: App, c: SweepContext, s: Sweep): Promise<Sweep> {
  const rows = await all<RunRow>(app.db, `select id, user_id, title, input, output, error, parent_id, created_at from runs
    where created_at >= ? ${s.after ? "and (created_at, id) > (?, ?)" : ""} order by created_at, id limit ${RUNS}`, s.since, ...(s.after ?? []));
  for (const r of rows) if (await cleanRun(app, c, r)) count(s, "runs");
  const last = rows.at(-1);
  return onward(s, rows.length < RUNS || !last ? null : [last.created_at, last.id]);
}

/** One run's own records: whether any of it was in them. */
async function cleanRun(app: App, c: SweepContext, r: RunRow): Promise<boolean> {
  const mine = !c.people || c.people.has(r.user_id ?? "");
  const events = await all<{ seq: number; type: string; data: string }>(app.db, `select seq, type, data from run_events where run_id = ? ${mine ? "" : "and type in ('source-read', 'source-batch')"} order by seq`, r.id);
  const related = c.related.has(r.id) || !!r.parent_id && c.related.has(r.parent_id) || names(c, r.input ?? "") || events.some((e) => names(c, e.data));
  if (!related && !mine) return false;
  if (related && !c.related.has(r.id)) {
    c.related.add(r.id);
    await run(app.db, `insert into erasure_items(erasure_id, kind, ref, class, state, updated_at) values(?, 'run', ?, 'trace', 'hidden', ?) on conflict do nothing`, c.erasureId, r.id, now());
  }
  const only = onlyAbout(r.input ?? "", (id) => c.sources.get(id) === true);
  const passages = related || c.people ? c.all : c.sole;
  const clean = async (v: string | null) => (v === null || v === "" ? null : only ? blankStored(v) : await passages.scrubStored(v, related));
  let hit = false;
  for (const e of mine ? events : await all<{ seq: number; type: string; data: string }>(app.db, "select seq, type, data from run_events where run_id = ? order by seq", r.id)) {
    if (e.type === "prompt") { if (await keptPrompts(app, c, e.data, related || only)) hit = true; }
    const data = await clean(e.data);
    if (data !== null && data !== e.data && await c.hold.patch("run_events", [{ run_id: r.id, seq: e.seq }], { data })) hit = true;
  }
  const patch = Object.fromEntries(await seqFlatMap(["title", "input", "output", "error"] as const, async (k) => { const v = k === "title" && only ? REMOVED : await clean(r[k]); return v === null || v === r[k] ? [] : [[k, v]]; }));
  if (Object.keys(patch).length && await c.hold.patch("runs", [{ id: r.id }], patch)) hit = true;
  if (related) await scratch(app, c, join("runs", r.id));
  return hit;
}

/** Runs that wrote again what rested on it: what they were given has none of it, what they answered may. */
export async function cleanRuns(app: App, c: SweepContext, ids: readonly string[]) {
  for (const id of ids) {
    c.related.add(id);
    const r = await one<RunRow>(app.db, "select id, user_id, title, input, output, error, parent_id, created_at from runs where id = ?", id);
    if (r) await withinTx(app.db, () => cleanRun(app, c, r));
  }
}

async function tablePage(app: App, c: SweepContext, s: Sweep, t: Trace): Promise<Sweep> {
  const keys = t.key.map((k) => `t.${k}`).join(", ");
  const where = [...(t.at ? [`t.${t.at} >= ?`] : []), ...(s.after ? [`(${keys}) > (${t.key.map(() => "?").join(", ")})`] : [])];
  const rows = await all<Record<string, SQLInputValue>>(app.db, `select ${keys}, ${t.text.map((x) => `t."${x}"`).join(", ")}, ${t.user ?? "null"} user_, ${t.run ? `t.${t.run}` : "null"} run_ from ${t.table} t
    ${where.length ? `where ${where.join(" and ")}` : ""} order by ${keys} limit ${ROWS}`, ...(t.at ? [s.since] : []), ...(s.after ?? []));
  for (const r of rows) {
    const related = typeof r.run_ === "string" && c.related.has(r.run_);
    const owned = t.user && typeof r.user_ === "string";
    if (!related && owned && c.people && !c.people.has(r.user_ as string)) continue;
    const passages = related || owned && c.people ? c.all : c.sole;
    const patch: Record<string, string> = {};
    for (const x of t.text) {
      const v = r[x];
      if (typeof v !== "string" || !v) continue;
      const next = await passages.scrubStored(v, related);
      if (next !== null) patch[x] = t.whole ? JSON.stringify(REMOVED) : next;
    }
    if (!Object.keys(patch).length || !await c.hold.patch(t.table, [Object.fromEntries(t.key.map((k) => [k, r[k]]))], patch)) continue;
    // What it is found by is of the words as they were: made again from what is left.
    if (t.table === "search_uses") await reindexUses(app, [Number(r.id)]);
    count(s, t.table);
  }
  const last = rows.at(-1);
  return onward(s, rows.length < ROWS || !last ? null : t.key.map((k) => last[k]));
}

/** What was said to the assistant and by it, kept as materials line by line: a line keeps its place. */
async function transcriptsPage(app: App, c: SweepContext, s: Sweep): Promise<Sweep> {
  const rows = await all<{ id: string; space_id: string; uri: string; title: string; mime: string | null; meta: string; text: string; owner_id: string | null }>(app.db,
    `select s.id, s.space_id, s.uri, s.title, s.mime, s.meta, s.text, p.owner_id from sources s left join spaces p on p.id = s.space_id
      where s.kind = 'conversation' and s.deleted_at is null and s.updated_at >= ? ${s.after ? "and s.id > ?" : ""} order by s.id limit 20`, s.since, ...(s.after ?? []));
  for (const r of rows) {
    const mine = !c.people || !!r.owner_id && c.people.has(r.owner_id), read = names(c, r.text);
    if (!mine && !read) continue;
    const was = r.text.split("\n"), lines = was.map((l) => c.all.scrub(l, read) ?? l), title = c.all.scrub(r.title, read) ?? r.title;
    const changed = lines.flatMap((l, i): [number, string, string][] => (l === was[i] ? [] : [[i + 1, was[i], l]]));
    if (!changed.length && title === r.title) continue;
    await c.hold.lines(r.id, changed);
    await c.hold.patch("sources", [{ id: r.id }], { title });
    await upsertSource(app, { spaceId: r.space_id, kind: "conversation", uri: r.uri, title, mime: r.mime, meta: json(r.meta, {}), text: lines.join("\n") });
    count(s, "transcripts");
  }
  return onward(s, rows.length < 20 ? null : [rows.at(-1)!.id]);
}

// ---- files ---------------------------------------------------------------------------

/** Searches past their time in `search_log`, a day's file at a time: a record with any of it in its words goes. */
async function archivePage(app: App, c: SweepContext, s: Sweep): Promise<Sweep> {
  const after = String(s.after?.[0] ?? ""), day = archivedDays(app).find((d) => d > after && d >= s.since.slice(0, 10));
  if (!day) return onward(s, null);
  const lines = archivedLines(app, day), left = lines.filter((l) => {
    const r = JSON.parse(l) as { query: string; user_id: string | null; run_id: string | null }, related = !!r.run_id && c.related.has(r.run_id);
    if (!related && r.user_id && c.people && !c.people.has(r.user_id)) return true;
    return !(related || r.user_id && c.people ? c.all : c.sole).find(r.query, related).length;
  });
  if (left.length < lines.length) {
    await c.hold.file(archiveFile(day));
    writeArchive(app, day, left);
    count(s, "search_archive");
  }
  return onward(s, [day]);
}

/** Frozen worlds (worlds.ts), a page of texts or rows at a time. */
async function frozenPage(app: App, c: SweepContext, s: Sweep): Promise<Sweep> {
  const { found, after } = await worldsPage(app, c, s.after, s.found.worlds ?? 0);
  if (found) s.found.worlds = (s.found.worlds ?? 0) + found;
  return onward(s, after);
}

/** What a turn was sent, kept by its hash (kernel/agent/prompt/prompt-log.ts): the whole file goes, the page says it was not kept. */
async function keptPrompts(app: App, c: SweepContext, data: string, close: boolean) {
  let hit = false;
  for (const hash of Object.values(json<{ kept?: Record<string, string> }>(data, {}).kept ?? {})) {
    if (typeof hash !== "string" || !/^[0-9a-f]{32}$/.test(hash)) continue;
    const path = join("prompt-log", hash.slice(0, 2), `${hash}.gz`), full = join(app.home, path);
    if (!existsSync(full) || !c.all.find(gunzipSync(readFileSync(full)).toString("utf8"), close).length) continue;
    await c.hold.file(path);
    hit = true;
  }
  return hit;
}

const MAX_FILE = 8 * 1024 * 1024;
/** The files under a directory of the data directory with any of it in them. */
async function scratch(app: App, c: SweepContext, dir: string, passages = c.all, close = true): Promise<number> {
  const assets = incomingFiles.get(app);
  if (assets) {
    let found = 0;
    for await (const file of assets.entries(dir.replaceAll("\\", "/"))) {
      if (file.kind !== "file" || file.size > MAX_FILE || file.name.split("/").some(n => n === ".git" || n === "node_modules")) continue;
      const [root, part] = file.name.split("/");
      if (WORLD_DIRS.has(join(root, part))) continue;
      const text = await assets.text(file.name, MAX_FILE);
      if (!text || text.includes("\u0000") || !passages.find(text, close).length) continue;
      await assets.remove(file.name);
      found++;
    }
    return found;
  }
  const root = join(app.home, dir);
  if (!existsSync(root)) return 0;
  let n = 0;
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules" && !WORLD_DIRS.has(path)) n += await scratch(app, c, path, passages, close); continue; }
    if (!e.isFile() || statSync(join(app.home, path)).size > MAX_FILE) continue;
    const text = readFileSync(join(app.home, path), "utf8");
    if (text.includes("\u0000") || !passages.find(text, close).length) continue;
    await c.hold.file(path);
    n++;
  }
  return n;
}
/** Evidence frozen for the evaluation set (loops/improve/evals/frozen.ts) is a copy of the material on disk. */
async function sweepFiles(app: App, c: SweepContext, s: Sweep) {
  const n = await scratch(app, c, "evals", c.sole, false);
  if (n) s.found.files = (s.found.files ?? 0) + n;
}

export const sweepOf = async (app: App, erasureId: string): Promise<Sweep | null> => json<Sweep | null>((await one<{ sweep: string | null }>(app.db, "select sweep from erasures where id = ?", erasureId))?.sweep ?? null, null);

import { coverBlocked } from "../identity/capture/blocks.ts";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { all, iterate, openDb, run, sqliteAll, stmt, sqliteRun, sqliteExec, exec, sqliteOne, one } from "../../core/db.ts";
import { now, sha256 } from "../../core/util.ts";
import { relocate } from "./pull-repos.ts";
import { modules, onModuleSync } from "../modules/sync.ts";

export type Row = Record<string, SQLInputValue>;
export type Table = { name: string; key: string[]; newer?: string; integer?: boolean; natural?: string[]; local?: string[] };
/**
 * “跟着我 / 仅私下” of sources, memories and items (kernel/identity/visibility/private.ts) goes by when it last changed,
 * not with the row's own time: pull.ts merges these on their own. A page's is in its file.
 */
export const RANGE_COLUMNS = ["visibility", "visibility_by", "visibility_at"];
/** What is set on a source apart from its content (仅私下, how much it counts), under the time each keeps of its own: setting it leaves the source's time alone, and the later setting stands. */
export const SET_APART: Record<string, string[]> = { visibility_at: RANGE_COLUMNS, attention_at: ["attention", "attention_by", "attention_at", "attention_reason", "attention_run"] };
/** Every business table belongs here. Search projections, credentials and capture/process state do not. */
const corePullTables: Table[] = [
  { name: "users", key: ["id"] },
  { name: "identities", key: ["channel", "external_id"] },
  { name: "space_members", key: ["space_id", "user_id"] },
  { name: "member_capability_overrides", key: ["user_id", "capability", "scope_kind", "scope_id"], newer: "updated_at" },
  { name: "roles", key: ["id"], newer: "updated_at" },
  { name: "space_relations", key: ["space_a", "space_b"], newer: "updated_at" },
  { name: "space_relation_declines", key: ["space_a", "space_b"], newer: "at" },
  { name: "items", key: ["id"], newer: "updated_at", local: RANGE_COLUMNS },
  { name: "item_chat_follow", key: ["item_id", "chat_id"], newer: "updated_at",
    local: ["empty_batches", "last_batch", "checked_at", "clues", "evidence"] },
  { name: "flow_objects", key: ["id"], newer: "updated_at" },
  // 需求的提醒和“不对”（items/tracking/signals/）：现在有效的以后算的为准，反馈只加。
  { name: "item_signals", key: ["item_id"], newer: "updated_at" },
  { name: "signal_feedback", key: ["id"] },
  // 往群里发过的、在等人看的（items/tracking/push/）：别的设备看得到发过什么，接着发的只有提它的那台。
  { name: "team_posts", key: ["id"], newer: "updated_at" },
  { name: "item_flows", key: ["item_id"], newer: "updated_at" },
  { name: "flow_gate_grants", key: ["flow_id", "stage_id", "user_id"], newer: "updated_at" },
  { name: "item_stages", key: ["item_id", "stage_id"], newer: "updated_at" },
  { name: "item_flow_rounds", key: ["item_id", "started_at", "round"], newer: "updated_at" },
  { name: "item_flow_reviews", key: ["item_id", "started_at"], newer: "updated_at" },
  { name: "item_stage_log", key: ["id"], integer: true, natural: ["sync_key"], newer: "at" },
  // Which outside tickets were agreed to and made for an item (loops/flows/requests/tickets.ts): only the device it was agreed on makes them.
  { name: "item_tickets", key: ["item_id", "kind"], newer: "updated_at", local: ["run_id", "ask_id"] },
  { name: "item_changes", key: ["id"], newer: "updated_at" },
  // A line's suggested next steps (items/lines.ts): travel with the item, the owner's latest answer wins.
  { name: "item_next", key: ["id"], newer: "updated_at" },
  // Who follows a shared line and what they care about (items/people.ts); the items put on one (items/shared-lines.ts).
  { name: "item_people", key: ["item_id", "user_id"], newer: "updated_at" },
  { name: "line_joins", key: ["id"], newer: "updated_at" },
  // 谁等谁和线上的里程碑（items/tracking/plan/）：去掉的也留着行，最后改的为准。
  { name: "item_links", key: ["item_id", "waits_for"], newer: "updated_at" },
  { name: "item_milestones", key: ["id"], newer: "updated_at" },
  // 有人从事项上摘掉过的单子（items/tracking/linked.ts）：别的设备也不自动挂回来。只加。
  { name: "item_object_skips", key: ["item_id", "object_id"] },
  // What the owner (or a member) kept, dropped or put off among proposals (items/choices.ts): the latest answer wins.
  { name: "owner_choices", key: ["user_id", "kind", "target"], newer: "updated_at" },
  { name: "conversations", key: ["id"], newer: "updated_at", local: ["agent_session", "agent_cwd"] },
  { name: "long_tasks", key: ["id"], newer: "updated_at", local: ["state"] },
  { name: "runs", key: ["id"], newer: "coalesce(finished_at, started_at, created_at)", local: ["profile_id", "lane", "not_before"] },
  { name: "card_interactions", key: ["id"], newer: "coalesce(handled_at, created_at)" },
  { name: "messages", key: ["id"] },
  { name: "run_events", key: ["run_id", "seq"] },
  { name: "run_scope", key: ["run_id", "kind", "key", "topic"] },
  { name: "notifications", key: ["id"] },
  { name: "handled_messages", key: ["channel", "message_id"] },
  { name: "chat_settings", key: ["channel", "chat_id"], newer: "sync_updated_at" },
  { name: "shadow_writes", key: ["id"] },
  // What each person said about their own captured chats and documents (kernel/identity/capture/rules.ts); one taken back or deleted keeps its row.
  { name: "capture_settings", key: ["user_id", "channel", "target_kind", "target"], newer: "updated_at" },
  { name: "capture_rules", key: ["id"], newer: "updated_at" },
  { name: "profile_proposals", key: ["id"], newer: "sync_updated_at" },
  // New proposal records travel; pending asks are localized by pull.ts, never reusable on this device.
  { name: "proposals", key: ["kind", "id"], newer: "updated_at" },
  { name: "item_repairs", key: ["id"] },
  { name: "item_update_proposals", key: ["id"], newer: "sync_updated_at" },
  // 整理结果与画像 (sources/findings.ts, sources/profiles.ts): rows are only added and marked superseded.
  { name: "source_findings", key: ["id"], newer: "updated_at", local: ["embedding"] },
  { name: "profile_facts", key: ["id"], newer: "updated_at" },
  { name: "asks", key: ["id"], newer: "sync_updated_at" },
  { name: "ask_other_recipients", key: ["user_id", "ask_id"] },
  { name: "ui_views", key: ["id"], local: ["delivered_at"] },
  { name: "ui_pages", key: ["id", "version"] },
  { name: "rules", key: ["id"], newer: "updated_at", local: ["enabled"] },
  { name: "archive_rules", key: ["id"], newer: "sync_updated_at" },
  { name: "repo_lessons", key: ["id"], newer: "updated_at" },
  { name: "attention_rules", key: ["id"], newer: "sync_updated_at" },
  { name: "rule_handled", key: ["rule_id", "key"] },
  { name: "schedules", key: ["id"], local: ["enabled"] },
  { name: "source_routes", key: ["source_id"], newer: "sync_updated_at" },
  { name: "source_locations", key: ["origin_space", "uri"], newer: "sync_updated_at" },
  { name: "item_checks", key: ["item_id"], newer: "checked_at" },
  { name: "lark_messages", key: ["message_id"], newer: "sync_updated_at" },
  { name: "digest_jobs", key: ["id"], newer: "updated_at" },
  { name: "digest_done", key: ["job_id", "source_id"] },
  { name: "reviews", key: ["id"], newer: "sync_updated_at" },
  // The id is derived from (plugin, user, collection, key), so the same record on two devices meets.
  { name: "plugin_records", key: ["id"], newer: "updated_at" },
  { name: "plugin_blocks", key: ["id"], newer: "updated_at" },
  { name: "lark_sent", key: ["message_id"], newer: "at" },
  // The id is derived from (message, person, emoji), so the same reaction on two devices meets.
  { name: "feedback", key: ["id"], newer: "coalesce(removed_at, at)" },
  // One row per answering run; a later label or revision wins.
  { name: "reply_outcomes", key: ["run_id"], newer: "max(at, coalesce(labelled_at, ''), coalesce(revised_at, ''), coalesce(checked_at, ''), coalesce(swept_at, ''))" },
  // The sweep of answers (agents/outcome-review.ts): tasks, kinds of task and data lookups, by their last change.
  { name: "reply_tasks", key: ["id"], newer: "updated_at" },
  { name: "task_types", key: ["id"], newer: "updated_at" },
  { name: "data_queries", key: ["id"], newer: "updated_at" },
  // Feishu knowledge-base tree (sources/catalog.ts): what was read last wins.
  { name: "wiki_spaces", key: ["id"], newer: "max(coalesce(checked_at, ''), coalesce(updated_at, ''))" },
  { name: "wiki_nodes", key: ["token"], newer: "coalesce(checked_at, '')" },
  { name: "wiki_node_homes", key: ["token"], newer: "at" },
  { name: "reply_samples", key: ["id"], newer: "max(created_at, coalesce(decided_at, ''), coalesce(settled_at, ''))" },
  // 「关注」(channels/listen.ts): the owner's settings for each, whichever node changed them last.
  { name: "listen_contexts", key: ["id"], newer: "updated_at" },
  // Ended cases are portable; prepareData removes live instances before merging.
  { name: "situation_instances", key: ["id"], newer: "coalesce(ended_at, started_at)", local: ["closing_run", "closing_deadline"] },
  // The problems each 关注 follows (channels/listen-problems.ts): where each stands, its last update wins.
  { name: "listen_problems", key: ["id"], newer: "updated_at" },
  { name: "source_node_levels", key: ["space_id", "node_key"], newer: "updated_at" },
  { name: "source_cites", key: ["source_id", "ref"] },
  { name: "source_aliases", key: ["alias_id"] },
  { name: "source_entries", key: ["id"], newer: "coalesce(revoked_at, created_at)" },
  // Citation anchors (sources/cite-anchors.ts): the passages records cited cannot be read again once their source is gone.
  { name: "cite_anchors", key: ["holder", "source_id", "line_start", "line_end"], newer: "checked_at" },
  // Compressed media: the variant file travels with files/, this row says which reference it answers.
  { name: "stored_file_uploads", key: ["name", "user_id"] },
  { name: "file_variants", key: ["original"], newer: "created_at" },
  // Requirement trees (items/requirements.ts): the node's last change wins; versions, links and states only add.
  { name: "req_nodes", key: ["id"], newer: "updated_at" },
  { name: "req_versions", key: ["id"] },
  { name: "req_links", key: ["id"] },
  { name: "req_status", key: ["id"], newer: "at" },
  // A task-driven delegation's checkpoints (agents/code-tasks.ts): numbered within the delegation, never rewritten.
  { name: "code_checkpoints", key: ["work_id", "seq"] },
  // Voice conversations of the question page (core/voice.ts): written once when the call ends.
  { name: "voice_sessions", key: ["id"], newer: "started_at" },
  ...[
    ["item_events", ["item_id", "at", "kind", "text"]],
    ["memory_recalls", ["memory_id", "run_id", "agent_profile", "at", "via"]],
    ["rule_firings", ["rule_id", "event_key", "at"]],
    ["source_moves", ["source_id", "from_space", "to_space", "at", "reason"]],
    ["source_notes", ["source_id", "line_start", "line_end", "kind", "note", "created_at"]],
    ["item_materials", ["item_id", "kind", "ref"]],
    ["review_findings", ["review_id", "file_path", "line", "title"]],
    // After review_findings: a task names its findings, a finding its task (both remapped below).
    ["code_tasks", ["work_id", "seq"]],
  ].map(([name, natural]) => ({ name: name as string, key: ["id"], newer: "sync_updated_at", integer: true, natural: natural as string[] })),
  { name: "code_task_run_history", key: ["work_id", "seq", "run_id"] },
];

/** Modules can pause data sync when disabled; by default their data still travels with pulls. */
export const pullTables: Table[] = [];
onModuleSync(enabled => {
  const tables = [...corePullTables];
  for (const m of modules()) {
    if (m.pull?.enabledOnly && !enabled.includes(m)) continue;
    for (const t of m.pull?.tables ?? []) {
      const after = m.pull?.after?.[t.name];
      if (!after) { tables.push(t); continue; }
      const at = tables.findIndex(t => t.name === after);
      if (at < 0) throw new Error(`模块 ${m.id} 的拉取表 ${t.name} 找不到前置表 ${after}`);
      tables.splice(at + 1, 0, t);
    }
  }
  pullTables.splice(0, pullTables.length, ...tables);
});

export async function columns(db: DatabaseSync, table: string, schema = "main") {
  return (await sqliteAll(db, `pragma ${schema}.table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

type Source = Row & { id: string; space_id: string; uri: string; kind: string; text: string; updated_at: string; deleted_at: string | null };
export type Prepared = {
  databasePath: string; joinedChats: Map<string, Source>; ids: Map<string, string>; lines: Map<string, number[]>; aliases: [string, string, string][];
  /** Entry identities remain separate from original source identities. Revoked rows are retained. */
  entryIds: Map<string, string>;
  /** Sources that are in another space on the other side than here (local id, the other side's space). */
  moves: { id: string; to: string }[];
};

/** Append missing occurrences, preserving every existing local line and its citation number. */
function joinChat(local: string, remote: string) {
  const kept = local ? local.split("\n") : [];
  const available = new Map<string, number[]>();
  kept.forEach((line, i) => {
    let slots = available.get(line);
    if (!slots) available.set(line, slots = []);
    slots.push(i + 1);
  });
  const used = new Map<string, number>();
  const lines = (remote ? remote.split("\n") : []).map((line) => {
    const n = used.get(line) ?? 0;
    used.set(line, n + 1);
    const have = available.get(line)?.[n];
    if (have) return have;
    kept.push(line);
    return kept.length;
  });
  return { text: kept.join("\n"), lines };
}

function mapRange(map: number[] | undefined, start: number, end: number) {
  if (!map) return [start, end];
  const range = map.slice(start - 1, end);
  let low = Infinity, high = -Infinity;
  for (const line of range) { low = Math.min(low, line); high = Math.max(high, line); }
  return range.length ? [low, high] : [start, end];
}

type RefMaps = Pick<Prepared, "ids" | "lines"> & Partial<Pick<Prepared, "entryIds">>;
export function rewriteRefs(text: string, prepared: RefMaps) {
  return text.replace(/src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g, (m: string, id: string, a: string, b: string) => {
    const target = prepared.entryIds?.get(id) ?? prepared.ids.get(id) ?? id;
    // Nothing of it changes here: left as written. Writing `#L8-L8` as `#L8` anyway made every pull
    // rewrite hundreds of pages, and the library here drift from the one it is a copy of.
    if (target === id && !prepared.lines.has(id)) return m;
    if (!a) return `src:${target}`;
    const [start, end] = mapRange(prepared.lines.get(id), Number(a), Number(b ?? a));
    return `src:${target}#L${start}${end !== start ? `-L${end}` : ""}`;
  });
}

/** Supervisor sessions, queued work and approval cards belong to the originating device. */
export async function pauseImportedLongTasks(db: DatabaseSync) {
  await run(db, "update items set status='snoozed' where id in (select item_id from long_tasks where status in ('draft','active')) and status='open'");
  await run(db, "update long_tasks set status='paused' where status in ('draft','active')");
  await run(db, "update long_tasks set state='{}' where state!='{}'");
}

/** Mutate only the private snapshot, never the peer or existing local evidence. */
/**
 * The rows of a table a few thousand at a time, in rowid order. Two weeks of run events are millions of
 * rows and more than a gigabyte of text: read in one piece, the merge ran out of memory. The caller may
 * change the rows it was given (by rowid); it does not add any.
 */
export async function* paged(db: DatabaseSync, table: string, fields: string, size = 2000): AsyncGenerator<Row> {
  const page = stmt(db, `select rowid as _rowid, ${fields} from ${table} where rowid > ? order by rowid limit ${size}`);
  for (let last = Number.MIN_SAFE_INTEGER; ; ) {
    const rows = await page.all(last) as Row[];
    if (!rows.length) return;
    yield* rows;
    last = Number(rows.at(-1)!._rowid);
  }
}

/** Converge the snapshot's entries with indexed, bounded batches of local candidates. */
async function prepareEntries(local: DatabaseSync, remote: DatabaseSync, prepared: Prepared) {
  await exec(remote, `create temporary table pull_entry_candidates as select * from source_entries;
    create unique index pull_entry_candidates_id on pull_entry_candidates(id);`);
  for await (const row of paged(remote, "pull_entry_candidates", "id,source_id")) {
    const id = String(row.id), sourceId = String(row.source_id);
    const lines = prepared.lines.get(sourceId);
    if (lines) prepared.lines.set(id, lines);
    await run(remote, "update pull_entry_candidates set source_id=? where id=?", prepared.ids.get(sourceId) ?? sourceId, id);
  }
  // Only keys are exposed through the attached private snapshot; candidates stay in its temp schema.
  await exec(remote, `create table pull_entry_keys(id text primary key,source_id text not null,space_id text not null);
    insert into pull_entry_keys select id,source_id,space_id from pull_entry_candidates;`);
  const page = stmt(remote, "select id from pull_entry_keys where id>? order by id limit 2000");
  const update = stmt(remote, `update pull_entry_candidates set space_id=?,source_id=?,proposal_id=?,created_by=?,created_at=?,
    revoked_at=?,revoked_by=?,revoke_reason=? where id=? and ?>coalesce(revoked_at,created_at)`);
  const insert = stmt(remote, `insert into pull_entry_candidates(id,space_id,source_id,proposal_id,created_by,created_at,revoked_at,revoked_by,revoke_reason)
    select ?,?,?,?,?,?,?,?,? where not exists(select 1 from pull_entry_candidates where id=?)`);
  await sqliteRun(local, "attach database ? as entry_pull", prepared.databasePath);
  try {
    for (let last = ""; ; ) {
      const keys = await page.all(last) as { id: string }[];
      if (!keys.length) break;
      const candidates = await all<Row>(local, `with incoming as (
        select id,source_id,space_id from entry_pull.pull_entry_keys where id>? order by id limit 2000)
        select e.* from incoming i join source_entries e on e.id=i.id
        union select e.* from incoming i cross join source_entries e where e.source_id=i.source_id and e.space_id=i.space_id and e.revoked_at is null`, last);
      for (const row of candidates) {
        const values = [row.space_id,row.source_id,row.proposal_id,row.created_by,row.created_at,row.revoked_at,row.revoked_by,row.revoke_reason];
        await update.run(...values, row.id, row.revoked_at ?? row.created_at);
        await insert.run(row.id, ...values, row.id);
      }
      // A local winner may have been revoked and shared again since this alias was recorded.
      // Resolve its current live entry by the same original and target space, within this batch.
      const aliases = await all<{ remote_key: string; local_key: string }>(local, `with recursive incoming as (
        select id from entry_pull.pull_entry_keys where id>? order by id limit 2000), mapped(remote_key,local_key) as (
        select a.remote_key,a.local_key from incoming i join pull_aliases a on a.table_name='source_entries' and a.remote_key=i.id
        union select m.remote_key,a.local_key from mapped m join pull_aliases a on a.table_name='source_entries' and a.remote_key=m.local_key)
        select m.remote_key,coalesce((select live.id from source_entries live
          where live.source_id=e.source_id and live.space_id=e.space_id and live.revoked_at is null
          order by live.created_at,live.id limit 1),m.local_key) as local_key
        from mapped m left join source_entries e on e.id=m.local_key and e.revoked_at is not null where not exists
          (select 1 from pull_aliases a where a.table_name='source_entries' and a.remote_key=m.local_key)`, last);
      for (const alias of aliases) prepared.entryIds.set(alias.remote_key, alias.local_key);
      last = keys.at(-1)!.id;
    }
  } finally { await sqliteExec(local, "detach database entry_pull"); }
  // The same rule as source merging: oldest (then id) stays; never delete a losing entry.
  await exec(remote, `create temporary table pull_entry_merges(id text primary key,into_id text not null);
    insert into pull_entry_merges select id,first_value(id) over (partition by source_id,space_id order by created_at,id)
    from pull_entry_candidates where revoked_at is null;`);
  for (const row of await all<{ id: string; into_id: string }>(remote, "select id,into_id from pull_entry_merges where id!=into_id"))
    prepared.entryIds.set(row.id, row.into_id);
  await run(remote, `update pull_entry_candidates set revoked_at=?,revoked_by=null,
    revoke_reason='拉取合并：并到条目 '||(select into_id from pull_entry_merges m where m.id=pull_entry_candidates.id)
    where id in (select id from pull_entry_merges where id!=into_id)`, now());
  for (const [id, into] of prepared.entryIds) {
    let target = into;
    while (prepared.entryIds.has(target)) target = prepared.entryIds.get(target)!;
    prepared.entryIds.set(id, target);
    prepared.aliases.push(["source_entries", id, target]);
  }
  // Close losers first, then map originals and insert any local candidate. The live index stays installed.
  await run(remote, `update source_entries as e set revoked_at=c.revoked_at,revoked_by=c.revoked_by,revoke_reason=c.revoke_reason
    from pull_entry_candidates c where e.id=c.id and c.revoked_at is not null`);
  await run(remote, `update source_entries as e set space_id=c.space_id,source_id=c.source_id,proposal_id=c.proposal_id,
    created_by=c.created_by,created_at=c.created_at,revoked_at=c.revoked_at,revoked_by=c.revoked_by,revoke_reason=c.revoke_reason
    from pull_entry_candidates c where e.id=c.id`);
  await run(remote, `insert into source_entries select c.* from pull_entry_candidates c
    where not exists(select 1 from source_entries e where e.id=c.id)`);
  await exec(remote, "drop table pull_entry_keys");
}

/** Inside the pull transaction, release live pairs before the generic insert pass takes their winner. */
export async function mergeEntryRevocations(db: DatabaseSync) {
  return Number((await run(db, `update main.source_entries as l set space_id=x.space_id,source_id=x.source_id,proposal_id=x.proposal_id,
    created_by=x.created_by,created_at=x.created_at,revoked_at=x.revoked_at,revoked_by=x.revoked_by,revoke_reason=x.revoke_reason
    from r.source_entries x where l.id=x.id and x.revoked_at is not null
    and x.revoked_at>coalesce(l.revoked_at,l.created_at) and x.source_id in (select id from main.sources)`)).changes);
}

/** Open the snapshot before the merge copies any attachments or installs repositories. */
export async function copyForMerge(dir: string): Promise<string> {
  const original = openDb(join(dir, "omem.db"), { snapshot: true });
  try {
    const databasePath = join(mkdtempSync(join(dir, "merge-")), "omem.db");
    await sqliteRun(original, "vacuum into ?", databasePath);
    return databasePath;
  } finally { original.close(); }
}

/** A row changed in the private copy is no newer than it was. */
export async function dropSyncTriggers(remote: DatabaseSync) {
  for (const t of await all<{ name: string }>(remote, "select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'")) await exec(remote, `drop trigger ${t.name}`);
}

function rewriteValue(prepared: Prepared, paths: Map<string, string>) {
  function rewrite(value: unknown): unknown {
    if (typeof value === "string") return relocate(prepared.entryIds.get(value) ?? prepared.ids.get(value) ?? rewriteRefs(value, prepared), paths);
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v)]));
    return value;
  }
  return rewrite;
}

// Read each source from the attached database on demand. Keep only chats that
// required a merge or redaction, instead of a second copy of every document in JS.
export async function* preparedSources(db: DatabaseSync, prepared: Prepared, paths: Map<string, string>) {
  const rewrite = rewriteValue(prepared, paths);
  for await (const row of iterate<Source>(db, "select * from r.sources")) {
    const source = prepared.joinedChats.get(row.id) ?? row;
    prepared.joinedChats.delete(row.id);
    source.meta = JSON.stringify(rewrite(JSON.parse(String(source.meta))));
    yield source;
  }
}

export async function prepareData(local: DatabaseSync, databasePath: string, paths: Map<string, string>): Promise<Prepared> {
  const remote = openDb(databasePath);
  await sqliteExec(remote, "pragma foreign_keys = off; pragma temp_store = memory");
  await dropSyncTriggers(remote);
  const prepared: Prepared = { databasePath, joinedChats: new Map(), ids: new Map(), entryIds: new Map(), lines: new Map(), aliases: [], moves: [] };
  try {
    await pauseImportedLongTasks(remote);
    await run(remote, "delete from situation_instances where status='active'");
    const lookup = stmt(local, "select * from sources where space_id = ? and uri = ?");
    // A source the other side has moved to another space is not at its new place here. It is the one
    // where it used to be (a move records the place it leaves in `source_locations`), unless the other
    // side has something else there now; a copy made by an earlier pull also still has its id.
    const named = !!await sqliteOne(remote, "select 1 from sqlite_master where name = 'pull_source_keys'");
    if (named) await exec(remote, "create index if not exists pull_source_keys_place on pull_source_keys(space_id, uri)");
    const earlier = new Map<string, string[]>();
    for (const p of await all<{ source_id: string; origin_space: string }>(remote, "select source_id, origin_space from source_locations")) earlier.set(p.source_id, [...(earlier.get(p.source_id) ?? []), p.origin_space]);
    const other = stmt(remote, `select 1 from sources where space_id = ? and uri = ? and id != ? and deleted_at is null${named ? " union all select 1 from pull_source_keys where space_id = ? and uri = ? and id != ?" : ""} limit 1`);
    const byId = stmt(local, "select * from sources where id = ?");
    // A source here that the other side has too, under the same id, is that one. It does not stand for
    // another of theirs that now sits at its place: they moved it elsewhere and something new came
    // there, and matched by place the two would become one source here (and collide wherever a table
    // holds one row per source).
    // The same holds for a copy they merged into another source (sources/duplicates.ts) and may since
    // have purged: their alias names it, and a document captured there again at its address is a new
    // one (their two aliases would become one here).
    const aliased = !!await sqliteOne(remote, "select 1 from sqlite_master where name = 'source_aliases'");
    const theirs = stmt(remote, `select 1 from sources where id = ?${named ? " union all select 1 from pull_source_keys where id = ?" : ""}${aliased ? " union all select 1 from source_aliases where alias_id = ?" : ""} limit 1`);
    const taken = async (s: Source, id: string) => s.id !== id && !!await theirs.get(...[s.id, ...(named ? [s.id] : []), ...(aliased ? [s.id] : [])]);
    const find = async (id: string, space: string, uri: string) => {
      const here = await lookup.get(space, uri) as Source | undefined;
      if (here && !await taken(here, id)) return here;
      // The same id first: that is certain. A place it left may by now hold the remains of another
      // source that was deleted there, which is not it.
      const same = await byId.get(id) as Source | undefined;
      let was = same && same.uri === uri ? same : undefined;
      if (!was)
        for (const origin of earlier.get(id) ?? []) {
          if (origin === space || await other.get(...(named ? [origin, uri, id, origin, uri, id] : [origin, uri, id]))) continue;
          const there = await lookup.get(origin, uri) as Source | undefined;
          if (there && !there.deleted_at && !await taken(there, id)) { was = there; break; }
        }
      if (was && !was.deleted_at) prepared.moves.push({ id: was.id, to: space });
      return was;
    };
    for await (const s of iterate<Source>(remote, "select * from sources")) {
      const have = await find(s.id, s.space_id, s.uri);
      prepared.ids.set(s.id, have?.id ?? s.id);
      // Single messages deleted here on purpose do not come back with their copy of the chat.
      if (s.kind === "chat" && !s.deleted_at) {
        const safe = await coverBlocked({ db: local }, s.space_id, s.text);
        if (safe !== s.text) {
          s.text = safe;
          prepared.joinedChats.set(s.id, s);
        }
      }
      if (have && !have.deleted_at && !s.deleted_at && (s.kind === "chat" || s.kind === "conversation")) {
        const remoteId = s.id;
        const merged = joinChat(have.text, s.text);
        prepared.lines.set(s.id, merged.lines);
        // What is set apart stays theirs here: which of the two is later is settled in the merge (pull.ts).
        const apart = Object.fromEntries(Object.values(SET_APART).flat().map((c) => [c, s[c]]));
        if (have.updated_at >= s.updated_at) Object.assign(s, have, apart, { id: remoteId });
        s.text = merged.text;
        s.hash = sha256(s.text);
        if (s.text !== have.text) s.updated_at = [s.updated_at, have.updated_at, now()].sort().at(-1)!;
        prepared.joinedChats.set(remoteId, s);
      }
    }
    // An incremental snapshot (pull-snapshot.ts `since`) leaves unchanged sources out and names them
    // instead: their ids are mapped the same way, so what refers to them is still rewritten.
    // A move does not change a source's own time, so a moved one is among these: its place here follows
    // in the merge (pull.ts).
    if (named)
      for (const k of await all<{ id: string; space_id: string; uri: string }>(remote, "select id, space_id, uri from pull_source_keys")) {
        if (prepared.ids.has(k.id)) continue;
        const have = await find(k.id, k.space_id, k.uri);
        prepared.ids.set(k.id, have?.id ?? k.id);
      }

    await prepareEntries(local, remote, prepared);

    // Line-bearing structured records need the mapping from the remote chat before its id changes.
    for (const name of ["lark_messages", "source_notes"])
      for await (const row of paged(remote, name, name === "lark_messages" ? "source_id,line" : "source_id,line_start,line_end")) {
        const map = prepared.lines.get(row.source_id as string);
        if (!map) continue;
        if (name === "lark_messages" && row.line)
          await run(remote, `update ${name} set line = ?, sync_updated_at = sync_updated_at where rowid = ?`, map[Number(row.line) - 1] ?? row.line, row._rowid);
        if (name === "source_notes" && row.line_start) {
          const [a, b] = mapRange(map, Number(row.line_start), Number(row.line_end ?? row.line_start));
          await run(remote, `update ${name} set line_start = ?, line_end = ? where rowid = ?`, a, b, row._rowid);
        }
      }

    const rewrite = rewriteValue(prepared, paths);
    for (const t of pullTables) {
      const fields = (await columns(remote, t.name)).filter((c) => !["id", "sync_key", "sync_updated_at"].includes(c) && !(t.name === "source_entries" && c === "source_id"));
      if (!fields.length) continue;
      for await (const row of paged(remote, t.name, fields.map((c) => `"${c.replaceAll('"', '""')}"`).join(","))) {
        const changes: [string, SQLInputValue][] = [];
        for (const c of fields) {
          const v = row[c];
          if (typeof v !== "string") continue;
          let next: string;
          // Only structured JSON is parsed. A long numeric card answer is text, not a JS number.
          try { next = /^[\s]*[\[{]/.test(v) ? JSON.stringify(rewrite(JSON.parse(v))) : rewrite(v) as string; }
          catch { next = rewrite(v) as string; }
          if (next !== v) changes.push([c, next]);
        }
        if (changes.length) await run(remote, `update ${t.name} set ${changes.map(([c]) => `"${c.replaceAll('"', '""')}" = ?`).join(",")} where rowid = ?`, ...changes.map(([, v]) => v), row._rowid);
      }
    }

    const idMaps = new Map<string, Map<number, number>>();
    for (const t of pullTables.filter((t) => t.integer)) {
      let next = Number((await one(local, `select coalesce(max(id), 0) n from ${t.name}`) as { n: number }).n);
      const idMap = new Map<number, number>();
      idMaps.set(t.name, idMap);
      // One lookup after another, each by an index: the row with the same sync key (the index on it
      // leaves out the empty ones, so the lookup says so too), the one an earlier pull paired it with,
      // then the natural key, which also recognises copies made before portable identities were
      // introduced. As one statement joined with "or" none of the indexes was used, and every row
      // taken read the whole table here: a hundred and fifty thousand recall records took hours.
      const bySync = stmt(local, `select id, sync_key from ${t.name} where sync_key = ? and sync_key != '' limit 1`);
      const paired = stmt(local, "select local_key from pull_aliases where table_name = ? and remote_key = ?");
      const natural = t.natural!.length === 1 && t.natural![0] === "sync_key" ? null : stmt(local, `select id, sync_key from ${t.name} where ${t.natural!.map((k) => `${k} is ?`).join(" and ")} limit 1`);
      const renumber = stmt(remote, `update ${t.name} set id = ?, sync_key = ? where id = ?`);
      for (const row of await all<Row>(remote, `select * from ${t.name} order by id`)) {
        const key = String(row.sync_key ?? "");
        let have = (key ? await bySync.get(key) : undefined) as { id: number; sync_key: string } | undefined;
        if (!have && key) {
          const local_key = (await paired.get(t.name, key) as { local_key: string } | undefined)?.local_key;
          if (local_key) have = await bySync.get(local_key) as typeof have;
        }
        have ??= await natural?.get(...t.natural!.map((k) => row[k] as SQLInputValue)) as typeof have;
        if (have && have.sync_key !== row.sync_key) prepared.aliases.push([t.name, row.sync_key as string, have.sync_key]);
        const id = have?.id ?? ++next;
        idMap.set(Number(row.id), id);
        await renumber.run(-Number(row.id), have?.sync_key ?? (row.sync_key as string), row.id as number);
      }
      const settle = stmt(remote, `update ${t.name} set id = ? where id = ?`);
      for (const [from, to] of idMap) await settle.run(to, -from);
      if (t.name === "code_tasks") {
        // A finding's task, and a task's findings (already renumbered above), in local ids.
        for (const row of await all<Row>(remote, "select id, task_id from review_findings where task_id is not null"))
          await run(remote, "update review_findings set task_id = ? where id = ?", idMap.get(Number(row.task_id)) ?? null, row.id);
        const findings = idMaps.get("review_findings") ?? new Map<number, number>();
        for (const row of await all<Row>(remote, "select id, origin from code_tasks")) {
          const origin = JSON.parse(String(row.origin ?? "{}")) as { findings?: number[] };
          if (!origin.findings?.length) continue;
          await run(remote, "update code_tasks set origin = ? where id = ?", JSON.stringify({ ...origin, findings: origin.findings.map((f) => findings.get(f) ?? f) }), row.id);
        }
      }
      if (t.name === "review_findings") {
        // Lesson evidence travels with curated space settings; finding ids are device-local integers.
        for (const row of await all<Row>(remote, "select id, evidence from repo_lessons")) {
          const evidence = JSON.parse(String(row.evidence)) as { finding?: number }[];
          for (const e of evidence) if (e.finding != null) e.finding = idMap.get(e.finding) ?? e.finding;
          await run(remote, "update repo_lessons set evidence=? where id=?", JSON.stringify(evidence), row.id);
        }
        for (const row of await all<Row>(remote, "select id, merged_into from review_findings where merged_into is not null"))
          await run(remote, "update review_findings set merged_into = ? where id = ?", idMap.get(Number(row.merged_into)) ?? null, row.id);
        // These are actionable numeric references, unlike the historical prose in reports.
        const remap = (v: unknown, key = ""): unknown => {
          if (typeof v === "number" && ["findingId", "findingIds", "into"].includes(key)) return idMap.get(v) ?? v;
          if (Array.isArray(v)) return v.map((x) => remap(x, key));
          if (v && typeof v === "object") {
            const finding = "decision" in v && "id" in v;
            return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x, finding && k === "id" ? "findingId" : k)]));
          }
          return v;
        };
        for (const table of ["runs", "asks", "run_events"]) {
          const fields = (await columns(remote, table)).filter((c) => ["input", "output", "context", "args", "data"].includes(c));
          for await (const row of paged(remote, table, fields.join(",")))
            for (const field of fields) {
              if (typeof row[field] !== "string") continue;
              try {
                const value = JSON.stringify(remap(JSON.parse(row[field] as string)));
                if (value !== row[field]) await run(remote, `update ${table} set ${field} = ? where rowid = ?`, value, row._rowid);
              } catch { /* Plain historical text has no actionable numeric references. */ }
            }
        }
      }
    }
  } finally { remote.close(); }
  return prepared;
}

export function rewriteLibrary(dir: string, prepared: RefMaps, paths: Map<string, string>) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.isSymbolicLink()) continue;
    const file = join(dir, e.name);
    if (e.isDirectory()) rewriteLibrary(file, prepared, paths);
    else if (e.name.endsWith(".md")) {
      const before = readFileSync(file, "utf8");
      const after = relocate(rewriteRefs(before, prepared), paths);
      if (before !== after) writeFileSync(file, after);
    }
  }
}

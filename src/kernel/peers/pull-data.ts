import { coverBlocked } from "../identity/capture/blocks.ts";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { all, iterate, run, stmt, sqliteExec, exec, sqliteOne, one, tx } from "../../core/db.ts";
import { chatLines, createMappings, mapping } from "./secure/mappings.ts";
import { columns, firstBatch, quote, valuesFor } from "./secure/batches.ts";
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
  { name: "source_addresses", key: ["address_key"] },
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

type Source = Row & { id: string; space_id: string; uri: string; kind: string; text: string; updated_at: string; deleted_at: string | null };
function references(remote: DatabaseSync) {
  return {
    joinedChats: mapping<string, Source>(remote, "chats"),
    ids: mapping<string, string>(remote, "sources"),
    lines: chatLines(remote),
    entryIds: mapping<string, string>(remote, "entries"),
  };
}
export type Prepared = ReturnType<typeof references>;

/** Append missing occurrences, preserving every existing local line and its citation number. */
function joinChat(local: string, remote: string) {
  // In an append-only history every existing citation still points to its line.
  if (!remote || remote === local || (local[remote.length] === "\n" && local.startsWith(remote))) return { text: local };
  if (!local || (remote[local.length] === "\n" && remote.startsWith(local))) return { text: remote };
  const kept = local.split("\n");
  const available = new Map<string, number[]>();
  kept.forEach((line, i) => {
    let slots = available.get(line);
    if (!slots) available.set(line, slots = []);
    slots.push(i + 1);
  });
  const used = new Map<string, number>();
  const lines = remote.split("\n").map((line) => {
    const n = used.get(line) ?? 0;
    used.set(line, n + 1);
    const have = available.get(line)?.[n];
    if (have) return have;
    kept.push(line);
    return kept.length;
  });
  return { text: kept.join("\n"), lines };
}

type RefMaps = {
  ids: Pick<Prepared["ids"], "get"> | Map<string, string>;
  lines?: Pick<Prepared["lines"], "range">;
  pageLines?: (body: string) => Promise<string>;
  entryIds?: Pick<Prepared["entryIds"], "get">;
};

export async function rewriteRefs(text: string, prepared: RefMaps) {
  let output = "", at = 0;
  for (const match of text.matchAll(/src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g)) {
    const [m, id, a, b] = match;
    const target = await prepared.entryIds?.get(id) ?? await prepared.ids.get(id) ?? id;
    const lines = a ? await prepared.lines?.range(id, Number(a), Number(b ?? a)) : undefined;
    // Keep unchanged links byte-for-byte, including #L8-L8.
    if (target === id && !lines) continue;
    output += text.slice(at, match.index) + `src:${target}`;
    if (a) {
      const [start, end] = lines ?? [Number(a), Number(b ?? a)];
      output += `#L${start}${end !== start ? `-L${end}` : ""}`;
    }
    at = match.index + m.length;
  }
  return output + text.slice(at);
}

/** Supervisor sessions, queued work and approval cards belong to the originating device. */
export async function pauseImportedLongTasks(db: DatabaseSync) {
  await run(db, "update items set status='snoozed' where id in (select item_id from long_tasks where status in ('draft','active')) and status='open'");
  await run(db, "update long_tasks set status='paused' where status in ('draft','active')");
  await run(db, "update long_tasks set state='{}' where state!='{}'");
}

/** Finish each bounded read before modifying its rows. The caller may change
 * existing rows, but never advances one beyond the cursor. */
export async function* paged(db: DatabaseSync, table: string, fields: string, size = 256): AsyncGenerator<Row> {
  const sql = `select rowid as _rowid, ${fields} from ${table} where rowid > ? order by rowid limit ${size}`;
  for (let last = Number.MIN_SAFE_INTEGER; ; ) {
    const rows = await firstBatch(db, sql, last);
    if (!rows.length) return;
    last = Number(rows.at(-1)!._rowid);
    yield* rows;
  }
}

/** Converge the snapshot's entries with indexed, bounded batches of local candidates. */
async function prepareEntries(local: DatabaseSync, remote: DatabaseSync, prepared: Prepared) {
  await exec(remote, `create table pull_entry_candidates as select * from source_entries where 0;
    create unique index pull_entry_candidates_id on pull_entry_candidates(id);
    create index pull_entry_live on pull_entry_candidates(source_id,space_id,created_at,id) where revoked_at is null;
    insert into pull_entry_candidates select * from source_entries;`);
  for await (const row of paged(remote, "pull_entry_candidates", "id,source_id")) {
    const id = String(row.id), sourceId = String(row.source_id);
    await prepared.lines.link(id, sourceId);
    const mapped = await prepared.ids.get(sourceId);
    if (mapped) await run(remote, "update pull_entry_candidates set source_id=? where id=?", mapped, id);
  }
  // Freeze the peer's keys before we add local candidates.
  await exec(remote, `create table pull_entry_keys(id text primary key,source_id text not null,space_id text not null);
    insert into pull_entry_keys select id,source_id,space_id from pull_entry_candidates;`);
  const update = stmt(remote, `update pull_entry_candidates set space_id=?,source_id=?,proposal_id=?,created_by=?,created_at=?,
    revoked_at=?,revoked_by=?,revoke_reason=? where id=? and ?>coalesce(revoked_at,created_at)`);
  const insert = stmt(remote, `insert into pull_entry_candidates(id,space_id,source_id,proposal_id,created_by,created_at,revoked_at,revoked_by,revoke_reason)
    select ?,?,?,?,?,?,?,?,? where not exists(select 1 from pull_entry_candidates where id=?)`);
  for (let last = ""; ; ) {
    const keys = await firstBatch(remote, "select id,source_id,space_id from pull_entry_keys where id>? order by id limit 256", last);
    if (!keys.length) break;
    const { fields, values, params } = valuesFor(keys, ["id", "source_id", "space_id"]);
    const candidates = await all<Row>(local, `with incoming${fields} as (${values})
      select e.* from incoming i join source_entries e on e.id=i.id
      union select e.* from incoming i cross join source_entries e where e.source_id=i.source_id and e.space_id=i.space_id and e.revoked_at is null`, ...params);
    for (const row of candidates) {
      const values = [row.space_id,row.source_id,row.proposal_id,row.created_by,row.created_at,row.revoked_at,row.revoked_by,row.revoke_reason];
      await update.run(...values, row.id, row.revoked_at ?? row.created_at);
      await insert.run(row.id, ...values, row.id);
    }
    // A local winner may have been revoked and shared again since this alias was recorded.
    // Resolve its current live entry by the same original and target space, within this batch.
    const aliases = await all<{ remote_key: string; local_key: string }>(local, `with recursive incoming${fields} as (${values}), mapped(remote_key,local_key) as (
      select a.remote_key,a.local_key from incoming i join pull_aliases a on a.table_name='source_entries' and a.remote_key=i.id
      union select m.remote_key,a.local_key from mapped m join pull_aliases a on a.table_name='source_entries' and a.remote_key=m.local_key)
      select m.remote_key,coalesce((select live.id from source_entries live
        where live.source_id=e.source_id and live.space_id=e.space_id and live.revoked_at is null
        order by live.created_at,live.id limit 1),m.local_key) as local_key
      from mapped m left join source_entries e on e.id=m.local_key and e.revoked_at is not null where not exists
        (select 1 from pull_aliases a where a.table_name='source_entries' and a.remote_key=m.local_key)`, ...params);
    for (const alias of aliases) await prepared.entryIds.set(alias.remote_key, alias.local_key);
    last = String(keys.at(-1)!.id);
  }
  // The live index supplies the first (oldest) candidate at each address.
  // Record all losers before revoking any of them.
  await exec(remote, `create table pull_entry_merges(id text primary key,into_id text not null);
    insert into pull_entry_merges select c.id,(select w.id from pull_entry_candidates w
      where w.source_id=c.source_id and w.space_id=c.space_id and w.revoked_at is null
      order by w.created_at,w.id limit 1)
    from pull_entry_candidates c where c.revoked_at is null;`);
  const revokedAt = now();
  for await (const row of paged(remote, "pull_entry_merges", "id,into_id")) {
    if (row.id === row.into_id) continue;
    await prepared.entryIds.set(String(row.id), String(row.into_id));
    await run(remote, `update pull_entry_candidates set revoked_at=?,revoked_by=null,
      revoke_reason='拉取合并：并到条目 '||? where id=?`, revokedAt, row.into_id, row.id);
  }
  for await (const [id, into] of prepared.entryIds.entries()) {
    let target = into;
    const seen = new Set([id]);
    for (;;) {
      if (seen.has(target)) throw new Error("材料条目别名存在循环");
      seen.add(target);
      const next = await prepared.entryIds.get(target);
      if (!next) break;
      target = next;
    }
    if (target !== into) await prepared.entryIds.set(id, target);
    await run(remote, "insert into pull_pairs values('source_entries',?,?)", id, target);
  }
  await prepareAddresses(remote, prepared);
  // The candidates contain every incoming row plus the local winners. Refill
  // the private table directly, avoiding a full UPDATE FROM result in temp memory.
  await exec(remote, `delete from source_entries;
    insert into source_entries select * from pull_entry_candidates;
    drop table pull_entry_keys;
    drop table pull_entry_merges;
    drop table pull_entry_candidates`);
}

/** 此时 source_entries 仍是对方的原始编号，候选表已换算到本地。撤销的入口不能借重新分享复活。 */
async function prepareAddresses(remote: DatabaseSync, prepared: Prepared) {
  if (!prepared.ids.populated && !prepared.entryIds.populated && !prepared.lines.populated) return;
  const fields = `address_key,source_ref,space_id,
    (select source_id from source_entries e where e.id=a.source_ref) source_id,
    (select revoked_at from source_entries e where e.id=a.source_ref) revoked_at`;
  for await (const row of paged(remote, "source_addresses a", fields)) {
    const ref = String(row.source_ref);
    // 行号按对方原件的编号换算，地址本身没有编号，先让摘要指到同一份行映射。
    await prepared.lines.link(String(row.address_key), String(row.source_id ?? ref));
    if (row.revoked_at) continue;
    const target = row.source_id ? await prepared.entryIds.get(ref) : await prepared.ids.get(ref);
    if (!target) continue;
    if (row.source_id && !await one(remote, "select 1 from pull_entry_candidates where id=? and space_id=? and source_id=?",
      target, row.space_id, await prepared.ids.get(String(row.source_id)) ?? row.source_id))
      throw new Error("共享地址的入口与原件或目标空间不一致，已停止拉取");
    await run(remote, "update source_addresses set source_ref=? where address_key=?", target, row.address_key);
  }
}

/** A row changed in the private copy is no newer than it was. */
export async function dropSyncTriggers(remote: DatabaseSync) {
  for (const t of await all<{ name: string }>(remote, "select name from sqlite_master where type = 'trigger' and name glob '*_sync_*'")) await exec(remote, `drop trigger ${t.name}`);
}

function rewriteValue(prepared: Prepared, paths: Map<string, string>) {
  async function rewrite(value: unknown): Promise<unknown> {
    if (typeof value === "string") {
      const target = await prepared.entryIds.get(value) ?? await prepared.ids.get(value);
      return relocate(target ?? (value.includes("src:") ? await rewriteRefs(value, prepared) : value), paths);
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = await rewrite(value[i]);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) (value as Record<string, unknown>)[k] = await rewrite(v);
    }
    return value;
  }
  return rewrite;
}

export async function* preparedSources(remote: DatabaseSync, prepared: Prepared, paths: Map<string, string>) {
  const rewrite = rewriteValue(prepared, paths);
  for await (const row of paged(remote, "sources", "*")) {
    const source = await prepared.joinedChats.get(String(row.id)) ?? row as Source;
    source.meta = JSON.stringify(await rewrite(JSON.parse(String(source.meta))));
    // Written by omem itself: its citations follow the sources' ids here, as the pages' do.
    const text = source.kind === "work" ? relocate(await rewriteRefs(source.text, prepared), paths) : source.text;
    if (text !== source.text) Object.assign(source, { text, hash: sha256(text) });
    yield source;
  }
}

export async function prepareData(local: DatabaseSync, remote: DatabaseSync, paths: Map<string, string>): Promise<Prepared> {
  await sqliteExec(remote, "pragma foreign_keys = off");
  const prepared = references(remote);
  await tx(remote, async () => {
    await dropSyncTriggers(remote);
    await createMappings(remote);
    await pauseImportedLongTasks(remote);
    await run(remote, "delete from situation_instances where status='active'");
    // Match by identity without loading either document body. Only a chat with
    // overlapping history needs both texts during preparation.
    type Match = Pick<Source, "id" | "uri" | "deleted_at">;
    const lookup = stmt(local, "select id, uri, deleted_at from sources where space_id = ? and uri = ?");
    // A source the other side has moved to another space is not at its new place here. It is the one
    // where it used to be (a move records the place it leaves in `source_locations`), unless the other
    // side has something else there now; a copy made by an earlier pull also still has its id.
    const named = !!await sqliteOne(remote, "select 1 from sqlite_master where name = 'pull_source_keys'");
    const other = stmt(remote, `select 1 from sources where space_id = ? and uri = ? and id != ? and deleted_at is null${named ? " union all select 1 from pull_source_keys where space_id = ? and uri = ? and id != ?" : ""} limit 1`);
    const byId = stmt(local, "select id, uri, deleted_at from sources where id = ?");
    // A source here that the other side has too, under the same id, is that one. It does not stand for
    // another of theirs that now sits at its place: they moved it elsewhere and something new came
    // there, and matched by place the two would become one source here (and collide wherever a table
    // holds one row per source).
    // The same holds for a copy they merged into another source (sources/duplicates.ts) and may since
    // have purged: their alias names it, and a document captured there again at its address is a new
    // one (their two aliases would become one here).
    const aliased = !!await sqliteOne(remote, "select 1 from sqlite_master where name = 'source_aliases'");
    const theirs = stmt(remote, `select 1 from sources where id = ?${named ? " union all select 1 from pull_source_keys where id = ?" : ""}${aliased ? " union all select 1 from source_aliases where alias_id = ?" : ""} limit 1`);
    const taken = async (s: Match, id: string) => s.id !== id && !!await theirs.get(...[s.id, ...(named ? [s.id] : []), ...(aliased ? [s.id] : [])]);
    const find = async (id: string, space: string, uri: string) => {
      const here = await lookup.get(space, uri) as Match | undefined;
      if (here && !await taken(here, id)) return here;
      // The same id first: that is certain. A place it left may by now hold the remains of another
      // source that was deleted there, which is not it.
      const same = await byId.get(id) as Match | undefined;
      let was = same && same.uri === uri ? same : undefined;
      if (!was)
        for await (const { origin_space: origin } of iterate<{ origin_space: string }>(remote, "select origin_space from source_locations where source_id = ?", id)) {
          if (origin === space || await other.get(...(named ? [origin, uri, id, origin, uri, id] : [origin, uri, id]))) continue;
          const there = await lookup.get(origin, uri) as Match | undefined;
          if (there && !there.deleted_at && !await taken(there, id)) { was = there; break; }
        }
      if (was && !was.deleted_at) await run(remote, "insert into pull_moves values(?,?)", was.id, space);
      return was;
    };
    for await (const row of paged(remote, "sources", "id,space_id,uri,kind,deleted_at")) {
      const key = row as Pick<Source, "id" | "space_id" | "uri" | "kind" | "deleted_at">;
      const found = await find(key.id, key.space_id, key.uri);
      if (found && found.id !== key.id) await prepared.ids.set(key.id, found.id);
      if (key.deleted_at || (key.kind !== "chat" && key.kind !== "conversation")) continue;
      if (key.kind === "conversation" && (!found || found.deleted_at)) continue;
      const s = (await one<Source>(remote, "select * from sources where id=?", key.id))!;
      // Single messages deleted here on purpose do not come back with their copy of the chat.
      const before = s.text;
      if (s.kind === "chat") s.text = await coverBlocked({ db: local }, s.space_id, s.text);
      const have = found && !found.deleted_at ? await one<Source>(local, "select * from sources where id=? and deleted_at is null", found.id) : undefined;
      if (!have) {
        if (s.text !== before) await prepared.joinedChats.set(key.id, s);
        continue;
      }
      const merged = joinChat(have.text, s.text);
      if (merged.lines) await prepared.lines.set(key.id, merged.lines);
      // What is set apart stays theirs here: which of the two is later is settled in the merge.
      const apart = Object.fromEntries(Object.values(SET_APART).flat().map((c) => [c, s[c]]));
      if (have.updated_at >= s.updated_at) Object.assign(s, have, apart, { id: key.id });
      s.text = merged.text;
      s.hash = sha256(s.text);
      if (s.text !== have.text) s.updated_at = [s.updated_at, have.updated_at, now()].sort().at(-1)!;
      await prepared.joinedChats.set(key.id, s);
    }
    // An incremental snapshot (pull-snapshot.ts `since`) leaves unchanged sources out and names them
    // instead: their ids are mapped the same way, so what refers to them is still rewritten.
    // A move does not change a source's own time, so a moved one is among these: its place here follows
    // in the merge (pull.ts).
    if (named)
      for await (const row of paged(remote, "pull_source_keys", "id,space_id,uri")) {
        const k = row as { id: string; space_id: string; uri: string };
        if (await one(remote, "select 1 from sources where id=?", k.id)) continue;
        const have = await find(k.id, k.space_id, k.uri);
        if (have && have.id !== k.id) await prepared.ids.set(k.id, have.id);
      }

    await prepareEntries(local, remote, prepared);

    // Line-bearing structured records need the mapping from the remote chat before its id changes.
    if (prepared.lines.populated) for (const name of ["lark_messages", "source_notes"])
      for await (const row of paged(remote, name, name === "lark_messages" ? "source_id,line" : "source_id,line_start,line_end")) {
        const start = Number(name === "lark_messages" ? row.line : row.line_start);
        if (!start || !row.source_id) continue;
        const range = await prepared.lines.range(String(row.source_id), start, Number(row.line_end ?? start));
        if (!range) continue;
        if (name === "lark_messages")
          await run(remote, `update ${name} set line = ?, sync_updated_at = sync_updated_at where rowid = ?`, range[0], row._rowid);
        else await run(remote, `update ${name} set line_start = ?, line_end = ? where rowid = ?`, ...range, row._rowid);
      }

    // Most incremental pulls keep every identifier. In that case even very large
    // run events can pass through without parsing and serializing their JSON.
    const rewrite = rewriteValue(prepared, paths);
    if (paths.size || prepared.ids.populated || prepared.entryIds.populated || prepared.lines.populated) for (const t of pullTables) {
      if (t.name === "source_addresses") continue; // 上面已按原件和入口分别换算，空间与地址摘要不参与替换。
      const fields = (await columns(remote, t.name)).filter((c) => !["id", "sync_key", "sync_updated_at"].includes(c) && !(t.name === "source_entries" && c === "source_id"));
      if (!fields.length) continue;
      for await (const row of paged(remote, t.name, fields.map(quote).join(","))) {
        const changes: [string, SQLInputValue][] = [];
        for (const c of fields) {
          const v = row[c];
          if (typeof v !== "string") continue;
          // Only structured JSON is parsed. A long numeric card answer is text.
          let parsed: unknown = v;
          if (/^\s*[\[{]/.test(v)) try { parsed = JSON.parse(v); } catch { /* plain text */ }
          const next = parsed === v ? await rewrite(v) as string : JSON.stringify(await rewrite(parsed));
          if (next !== v) changes.push([c, next]);
        }
        if (changes.length) await run(remote, `update ${t.name} set ${changes.map(([c]) => `${quote(c)} = ?`).join(",")} where rowid = ?`, ...changes.map(([, v]) => v), row._rowid);
      }
    }

    const findings = mapping<number, number>(remote, "review_findings");
    for (const t of pullTables.filter((t) => t.integer)) {
      let next = Number((await one(local, `select coalesce(max(id), 0) n from ${t.name}`) as { n: number }).n);
      const idMap = t.name === "review_findings" ? findings : mapping<number, number>(remote, t.name);
      // One lookup after another, each by an index: the row with the same sync key (the index on it
      // leaves out the empty ones, so the lookup says so too), the one an earlier pull paired it with,
      // then the natural key, which also recognises copies made before portable identities were
      // introduced. As one statement joined with "or" none of the indexes was used, and every row
      // taken read the whole table here: a hundred and fifty thousand recall records took hours.
      const bySync = stmt(local, `select id, sync_key from ${t.name} where sync_key = ? and sync_key != '' limit 1`);
      const paired = stmt(local, "select local_key from pull_aliases where table_name = ? and remote_key = ?");
      const natural = t.natural!.length === 1 && t.natural![0] === "sync_key" ? null : stmt(local, `select id, sync_key from ${t.name} where ${t.natural!.map((k) => `${k} is ?`).join(" and ")} limit 1`);
      const renumber = stmt(remote, `update ${t.name} set id = ?, sync_key = ? where id = ?`);
      for await (const row of paged(remote, t.name, "*")) {
        const key = String(row.sync_key ?? "");
        let have = (key ? await bySync.get(key) : undefined) as { id: number; sync_key: string } | undefined;
        if (!have && key) {
          const local_key = (await paired.get(t.name, key) as { local_key: string } | undefined)?.local_key;
          if (local_key) have = await bySync.get(local_key) as typeof have;
        }
        have ??= await natural?.get(...t.natural!.map((k) => row[k] as SQLInputValue)) as typeof have;
        if (have && have.sync_key !== row.sync_key) await run(remote, "insert into pull_pairs values(?,?,?)", t.name, row.sync_key, have.sync_key);
        const id = have?.id ?? ++next;
        await idMap.set(Number(row.id), id);
        await renumber.run(-Number(row.id), have?.sync_key ?? (row.sync_key as string), row.id as number);
      }
      const settle = stmt(remote, `update ${t.name} set id = ? where id = ?`);
      for await (const [from, to] of idMap.entries()) await settle.run(to, -from);
      if (t.name === "code_tasks") {
        // A finding's task, and a task's findings (already renumbered above), in local ids.
        for await (const row of paged(remote, "review_findings", "id, task_id")) if (row.task_id != null)
          await run(remote, "update review_findings set task_id = ? where id = ?", await idMap.get(Number(row.task_id)) ?? null, row.id);
        for await (const row of paged(remote, "code_tasks", "id, origin")) {
          const origin = JSON.parse(String(row.origin ?? "{}")) as { findings?: number[] };
          if (!origin.findings?.length) continue;
          for (const [i, f] of origin.findings.entries()) origin.findings[i] = await findings.get(f) ?? f;
          await run(remote, "update code_tasks set origin = ? where id = ?", JSON.stringify(origin), row.id);
        }
      }
      if (t.name === "review_findings" && findings.populated) {
        // Lesson evidence travels with curated space settings; finding ids are device-local integers.
        for await (const row of paged(remote, "repo_lessons", "id, evidence")) {
          const evidence = JSON.parse(String(row.evidence)) as { finding?: number }[];
          for (const e of evidence) if (e.finding != null) e.finding = await idMap.get(e.finding) ?? e.finding;
          await run(remote, "update repo_lessons set evidence=? where id=?", JSON.stringify(evidence), row.id);
        }
        for await (const row of paged(remote, "review_findings", "id, merged_into")) if (row.merged_into != null)
          await run(remote, "update review_findings set merged_into = ? where id = ?", await idMap.get(Number(row.merged_into)) ?? null, row.id);
        // These are actionable numeric references, unlike the historical prose in reports.
        const remap = async (v: unknown, key = ""): Promise<unknown> => {
          if (typeof v === "number" && ["findingId", "findingIds", "into"].includes(key)) return await idMap.get(v) ?? v;
          if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) v[i] = await remap(v[i], key);
          } else if (v && typeof v === "object") {
            const finding = "decision" in v && "id" in v;
            for (const [k, x] of Object.entries(v)) (v as Record<string, unknown>)[k] = await remap(x, finding && k === "id" ? "findingId" : k);
          }
          return v;
        };
        for (const table of ["runs", "asks", "run_events"]) {
          const fields = (await columns(remote, table)).filter((c) => ["input", "output", "context", "args", "data"].includes(c));
          for await (const row of paged(remote, table, fields.join(",")))
            for (const field of fields) {
              if (typeof row[field] !== "string") continue;
              let parsed: unknown;
              try { parsed = JSON.parse(row[field] as string); } catch { continue; }
              const value = JSON.stringify(await remap(parsed));
              if (value !== row[field]) await run(remote, `update ${table} set ${field} = ? where rowid = ?`, value, row._rowid);
            }
        }
      }
    }
  });
  return prepared;
}

export async function rewriteLibrary(dir: string, prepared: RefMaps, paths: Map<string, string>): Promise<void> {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.isSymbolicLink()) continue;
    const file = join(dir, e.name);
    if (e.isDirectory()) await rewriteLibrary(file, prepared, paths);
    else if (e.name.endsWith(".md")) {
      const before = readFileSync(file, "utf8");
      const body = prepared.pageLines ? await prepared.pageLines(before) : before;
      const after = relocate(await rewriteRefs(body, prepared), paths);
      if (before !== after) writeFileSync(file, after);
    }
  }
}

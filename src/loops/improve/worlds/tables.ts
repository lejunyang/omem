import { json } from "../../../core/util.ts";
import { OUTLINE_KIND } from "../../../context/wiki/outline/schema.ts";
import { isLesson, refsOf, sourcesIn, type Reach } from "./scope.ts";
import type { Row } from "./store.ts";

/** What can be left out when a world is assembled (restore.ts). `memories` are what is known; preferences and what a role has learnt stay, or the writing would change with them. */
export type Part = "pages" | "conversations" | "memories";
/** Which rows of a table go into a world, in the order they are read and put back. */
export type WorldTable = {
  name: string;
  /** A condition on columns every version has, and a list for its `json_each(?)`. None: the whole table. */
  rows?: (r: Reach) => [where: string, list: Iterable<string>];
  /** Asked of each row. A column an older source has not got reads as undefined. */
  keep?: (row: Row, r: Reach) => unknown;
  /** Seen for each row kept: what it points at in tables further down. */
  note?: (row: Row, r: Reach) => void;
  /** Columns that stay behind. */
  drop?: string[];
  edit?: (row: Row, r: Reach) => Row;
  /** Columns whose text is kept apart, by hash. */
  long?: string[];
  part?: Part | ((row: Row) => Part | null);
  /** Worked out by building the index, then set to what it was. */
  after?: true;
};

const IN = "in (select value from json_each(?))";
const by = (column: string, list: (r: Reach) => Iterable<string>) => (r: Reach): [string, Iterable<string>] => [`${column} ${IN}`, list(r)];
const bySpace = by("space_id", (r) => r.whole), bySource = by("source_id", (r) => r.sources);
const add = (to: Set<string>, ...ids: unknown[]) => { for (const id of ids) if (typeof id === "string" && id) to.add(id); };
const some = (refs: string[], r: Reach) => sourcesIn(refs).some((id) => r.sources.has(id));
const every = (refs: string[], r: Reach) => sourcesIn(refs).every((id) => r.sources.has(id));
const pick = (value: unknown, keys: string[]) => JSON.stringify(Object.fromEntries(Object.entries(json<Record<string, unknown>>(value as string, {})).filter(([k]) => keys.includes(k))));
const holderPart = (ref: string): Part | null => (ref.startsWith("page:") ? "pages" : /^mem(ory)?:/.test(ref) ? "memories" : null);

/** Where reading, writing up and looking after memories have got to (src/context/{sources,wiki,memory}); a trailing `:` is a prefix. */
const KEYS: { key: string; keep?: (rest: string, value: string, r: Reach) => boolean; part?: Part }[] = [
  { key: "ingest_to:", keep: (id, _, r) => r.sources.has(id) },
  { key: "ingest_read:", keep: (rest, _, r) => rest.startsWith(`${r.user}:`) && r.sources.has(rest.slice(r.user.length + 1)) },
  { key: "wiki-checked:", keep: (space, _, r) => r.whole.has(space), part: "pages" },
  { key: "wiki-checks:", keep: (page, _, r) => r.pages.has(page), part: "pages" },
  { key: "wiki-gen:", keep: (_, value, r) => r.whole.has(json<{ spaceId?: string }>(value, {}).spaceId ?? ""), part: "pages" },
  { key: "distill_since" }, { key: "distill_backlog" }, { key: "distill_leads_since" }, { key: "distill_file_leads_at" },
  { key: "dream_at" }, { key: "dream_consolidate_night" }, { key: "dream_consolidated:" }, { key: "quality_flagged" },
  // Which chat id is the owner's: the channel settings that would say so stay behind.
  { key: "profile_owner_id" },
];
const keyOf = (key: unknown) => KEYS.find((k) => (k.key.endsWith(":") ? String(key).startsWith(k.key) : key === k.key));

export const TABLES: WorldTable[] = [
  // Whose and where. A path, an address or a repository's setup says nothing about the knowledge in it.
  { name: "spaces", rows: by("id", (r) => r.spaces.map((s) => s.id)),
    edit: (s, r) => ({ ...s, root_path: null, parent_id: r.spaces.some((x) => x.id === s.parent_id) ? s.parent_id : null, settings: pick(s.settings, ["autoIngest", "autoOrganize", "autoLint", "larkAccess", "exclude"]) }) },
  { name: "space_relations", keep: (x, r) => r.whole.has(String(x.space_a)) && r.whole.has(String(x.space_b)) },
  { name: "space_members", rows: bySpace, note: (m, r) => add(r.wanted.people, m.user_id) },
  { name: "users", keep: (u, r) => u.id === r.user || r.wanted.people.has(String(u.id)) || r.spaces.some((s) => s.row.owner_id === u.id),
    edit: (u, r) => ({ ...u, email: null, avatar: null, settings: u.id === r.user ? pick(u.settings, ["answers"]) : "{}" }) },
  { name: "roles" },

  // Materials, and what reading them left.
  { name: "sources", rows: by("id", (r) => r.sources), long: ["text"], part: (s) => (s.kind === "conversation" || s.kind === "work" ? "conversations" : null) },
  { name: "source_viewers", rows: bySource, keep: (v, r) => v.user_id === r.user },
  { name: "source_access", rows: bySource, keep: (v, r) => v.user_id === r.user },
  { name: "source_entries", rows: bySource, keep: (e, r) => r.whole.has(String(e.space_id)), note: (e, r) => add(r.taken.sourceRefs, e.id) },
  { name: "source_aliases", rows: bySource, note: (a, r) => add(r.taken.sourceRefs, a.alias_id) },
  // 地址可能仍指向改名前的标题。只带入这次冻结的原件、分享入口和旧编号的绑定。
  { name: "source_addresses", rows: by("space_id", (r) => r.spaces.map(s => s.id)),
    keep: (a, r) => r.sources.has(String(a.source_ref)) || r.taken.sourceRefs.has(String(a.source_ref)) },
  { name: "source_routes", rows: bySource },
  { name: "source_locations", rows: bySource },
  { name: "source_notes", rows: bySource },
  { name: "source_findings", rows: bySource, drop: ["embedding"], note: (f, r) => {
    add(r.wanted.findings, f.id);
    add(r.wanted.items, f.item_id);
    add(r.wanted.people, ...json<{ id?: string }[]>(f.people as string, []).map((p) => p.id));
  } },
  { name: "profile_facts", keep: (f, r) => some(refsOf(f.refs), r) && every(refsOf(f.refs), r), note: (f, r) => {
    add(r.wanted.facts, f.id);
    if (String(f.subject).startsWith("person:")) add(r.wanted.people, String(f.subject).slice(7));
  } },
  { name: "source_node_levels", rows: bySpace },
  { name: "source_cites", rows: bySource },
  { name: "digest_jobs", rows: bySpace, note: (j, r) => add(r.taken.jobs, j.id) },
  { name: "digest_done", rows: bySource, keep: (d, r) => r.taken.jobs.has(String(d.job_id)) },
  { name: "chat_reads", rows: bySource },
  { name: "source_reads", rows: bySource },

  // Feishu: the messages chats are made of, who said them, and the directories documents came from.
  { name: "lark_messages", rows: bySource, note: (m, r) => add(r.wanted.people, m.sender_id) },
  { name: "lark_message_lines", rows: bySource },
  { name: "lark_cursors", rows: by("chat_id", (r) => r.chats), drop: ["last_time", "last_ids", "oldest_ms", "backfill_to_ms", "backfill_ingest"] },
  { name: "lark_people", keep: (p, r) => [p.cli_open_id, p.bot_open_id, p.user_id, p.email].some((id) => r.wanted.people.has(String(id))),
    edit: (p, r) => ({ ...p, email: r.wanted.people.has(String(p.email)) ? p.email : null }) },
  { name: "wiki_spaces", rows: by("id", (r) => r.bases), drop: ["sample", "proposal"] },
  { name: "wiki_nodes", rows: by("wiki_space_id", (r) => r.bases), edit: (n, r) => ({ ...n, source_id: r.sources.has(String(n.source_id)) ? n.source_id : null }) },
  { name: "wiki_node_homes", rows: bySpace },

  // Memories. Of what was brought to mind, only as far back as passive recall looks.
  { name: "memories", rows: by("id", (r) => r.memories), drop: ["embedding"], part: (m) => (isLesson(m) ? null : "memories") },
  { name: "memory_folders", rows: bySpace, part: "memories" },
  { name: "memory_recalls", rows: by("memory_id", (r) => r.memories), keep: (x, r) => String(x.at) >= r.since },

  // Pages, and what they are written from. Their text is in the library; the row says when each was written.
  { name: "pages", rows: by("id", (r) => r.pages), drop: ["body"], part: "pages", after: true },
  { name: "page_cites", rows: by("page_id", (r) => r.pages), part: "pages", after: true },
  { name: "page_aliases", rows: bySpace, part: "pages" },
  { name: "page_corrections", rows: bySpace, part: "pages" },
  { name: "wiki_questions", rows: bySpace, keep: (q, r) => !r.sliced || every(refsOf(q.refs), r), part: "pages" },
  { name: "wiki_coverage_tries", rows: bySource, part: "pages" },
  { name: "proposals", rows: () => [`kind ${IN}`, [OUTLINE_KIND, "wiki.promote"]], keep: (p, r) => r.whole.has(json<{ spaceId?: string }>(p.change as string, {}).spaceId ?? ""), part: "pages" },
  { name: "distill_nominations", rows: bySpace, keep: (n, r) => !r.sliced || some(refsOf(n.refs), r) && every(refsOf(n.refs), r), part: "pages", note: (n, r) => {
    const refs = refsOf(n.refs), named = (kind: string) => refs.flatMap((x) => (x.startsWith(`${kind}:`) ? x.slice(kind.length + 1).replace(/#.*$/, "") : []));
    add(r.wanted.items, n.item_id, ...named("item"));
    add(r.wanted.queries, n.query_id, ...named("dq"));
    add(r.wanted.tasks, n.task_id, ...named("task"));
    add(r.wanted.events, ...named("run"));
    add(r.wanted.runs, n.run_id, n.batch_run, n.write_run, ...named("run"));
  } },
  { name: "distill_leads", rows: bySpace, keep: (l, r) => !r.sliced || (l.kind === "file" ? r.sources : r.wanted.findings).has(String(l.ref_id)), part: "pages", note: (l, r) => { if (l.kind === "query") add(r.wanted.queries, l.ref_id); } },

  // What nominations name: the question, the task and the run they came out of, the matter they belong to.
  { name: "data_queries", rows: by("id", (r) => r.wanted.queries), part: "conversations" },
  { name: "reply_tasks", rows: by("id", (r) => r.wanted.tasks), part: "conversations", note: (t, r) => add(r.wanted.types, t.type_id) },
  { name: "task_types", rows: by("id", (r) => r.wanted.types) },
  { name: "items", rows: bySpace, keep: (i, r) => (i.visibility !== "private" || i.user_id === r.user) && (r.wanted.items.has(String(i.id)) || some(refsOf(i.source_refs), r)), note: (i, r) => add(r.taken.items, i.id) },
  { name: "item_materials", rows: by("item_id", (r) => r.taken.items), keep: (m, r) => m.kind === "source" && r.sources.has(String(m.ref)) },
  // Whose run it was, or one that could read nothing its reader cannot (kernel/identity/permissions.ts canReadRun).
  { name: "runs", rows: by("id", (r) => r.wanted.runs), part: "conversations",
    keep: (x, r) => x.user_id === r.user || typeof x.scope === "string" && json<string[]>(x.scope, []).every((s) => r.spaces.some((y) => y.id === s)), note: (x, r) => add(r.taken.runs, x.id) },
  { name: "run_events", rows: by("run_id", (r) => [...r.wanted.events].filter((id) => r.taken.runs.has(id))), part: "conversations" },

  // What was looked for and opened.
  { name: "search_seen", rows: bySpace, part: (s) => holderPart(String(s.ref)) },
  { name: "search_log", keep: (s, r) => s.user_id === r.user && String(s.at) >= r.since, part: "conversations" },
  { name: "page_reads", rows: bySpace, part: "pages" },

  { name: "cite_anchors", rows: bySource, part: (a) => (String(a.holder).startsWith("page:") ? "pages" : null), after: true, keep: (a, r) => {
    const holder = String(a.holder), id = holder.slice(holder.indexOf(":") + 1);
    return ({ page: r.pages, mem: r.memories, sf: r.wanted.findings, pf: r.wanted.facts } as Record<string, Set<string>>)[holder.slice(0, holder.indexOf(":"))]?.has(id);
  } },
  { name: "kv", keep: (x, r) => { const k = keyOf(x.key); return k && (k.keep?.(String(x.key).slice(k.key.length), String(x.value), r) ?? true); }, part: (x) => keyOf(x.key)?.part ?? null },
];

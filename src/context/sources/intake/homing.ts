import { seqMap } from "../../../core/seq.ts";
import { performance } from "node:perf_hooks";
import { fileSource } from "../filter/share.ts";
import type { App } from "../../../core/app.ts";
import { chatBinding } from "../../../kernel/identity/capture-space.ts";
import { all, one, run, tx, withinTx, dbTurn, dbLater, dbBegun } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { nameForOthers, OWNER } from "../../../core/users.ts";
import { HttpError, json, now, sha256 } from "../../../core/util.ts";
import { lineRoot } from "../../../kernel/agent/host/home.ts";
import { scopeOf } from "../../../kernel/agent/run/run-scope.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { hostAccount, personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { adoptPending, listArchiveRules, moveSource, prepareArchive, queueArchive, REJUDGE, sourceRoute } from "./archive.ts";
import { backfillDocLinks, chatsLinking, docLinksComplete, docTokens } from "../links/doc-links.ts";
import { chatFacts, type Reader } from "./chat-brief.ts";
import { getSource, sourceText } from "../store.ts";
import { moveWorkFile } from "../work.ts";

/**
 * Material leaving the owner's personal space (docs/v2/loops/archive-routing.md). The host gathers facts
 * about where a source belongs — where it sits in a Feishu knowledge base and where its siblings went,
 * which chats linked it, which pages, items and memories of other spaces cite it, what the owner
 * marked it — and hands them to the archivist with the source; the archivist decides. A source the
 * archivist kept is judged again when new facts appear (a business page cites it, its folder's
 * documents were filed, a space or an archive rule changed), a few each night. Working files follow
 * the item or rule they belong to. Every move is recorded with its facts and can be undone; undoing
 * pins the source where the owner put it.
 *
 * Libraries are large (tens of thousands of sources, hundreds of thousands of messages) and all of
 * this runs on the server's one event loop: nothing here queries per source in a loop over the whole
 * library. The check builds its maps in a few set queries, computes in memory, and yields to the
 * event loop every few tens of milliseconds (`yielder`); it runs one at a time, in the background,
 * under a time limit, and picks up where it stopped next time (§7 of the design).
 */

/** The owner's personal spaces: what is filed out of. Other people's personal spaces are theirs. */
export async function homeSpaces(app: App): Promise<string[]> {
  return (await all<{ id: string }>(app.db, "select id from spaces where kind = 'personal' and owner_id = ?", OWNER)).map((r) => r.id);
}
/** Spaces material may be filed into: not personal, not a delegation's temporary index. */
async function businessSpaces(app: App) {
  return (await all<{ id: string }>(app.db, "select id from spaces where kind not in ('personal', 'worktree')")).map((r) => r.id);
}
const placeholders = (n: number) => Array(n).fill("?").join(",") || "''";
const NOT_ARCHIVED = ["code", "conversation", "activity", "work"];
const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/** Gives the event loop a turn whenever `sliceMs` of synchronous work has gone by since the last one. */
export function yielder(sliceMs = 30) {
  let t = performance.now();
  return async () => {
    if (performance.now() - t < sliceMs) return;
    await new Promise((r) => setImmediate(r));
    t = performance.now();
  };
}

// ---- evidence -------------------------------------------------------------------

export type Evidence = {
  /** Where it sits in a Feishu knowledge base; `kbSpace`: the space the owner filed that knowledge base under. */
  wiki?: { kb?: string; path?: string; parent?: string; kbSpace?: string };
  /** Other documents of the same knowledge-base folder, by the space they are in now. */
  siblings?: { space: string; n: number }[];
  /** Pages, items and memories of other spaces that cite it. */
  citedBy?: { space: string; pages?: string[]; items?: string[]; memories?: number }[];
  /** Captured chats whose messages link it, and the space each chat is bound to or kept in. */
  linkedIn?: { chat: string; title: string; space: string | null; bound: boolean; messages: number }[];
  /** The level set on it by hand (focus, reference, ignore…), not by a rule or a folder. */
  attention?: { level: string; by: string | null };
  /** A working file: the item or rule it belongs to and that one's space. */
  belongsTo?: { kind: "item" | "rule"; id: string; title: string; space: string };
  /** A chat: what 整理 wrote about it (its purpose, kind, what it talks about lately), each with the lines it rests on. */
  chatProfile?: { aspect: string; topic?: string; text: string; refs: string[] }[];
};

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** `src:<id>#L…` → id. */
const refId = (ref: unknown) => (typeof ref === "string" && ref.startsWith("src:") ? ref.slice(4).split("#")[0] : undefined);

/** For a set of sources: who cites them, by space (pages, items, memories; ids of merged duplicates count). */
async function citationsFor(app: App, ids: string[]) {
  const out = new Map<string, Map<string, { pages: string[]; items: string[]; memories: number }>>();
  if (!ids.length) return out;
  const owner = new Map<string, string>(ids.map((id) => [id, id]));
  for (const part of chunks(ids, 500))
    for (const a of await all<{ alias_id: string; source_id: string }>(app.db, `select alias_id, source_id from source_aliases where source_id in (${placeholders(part.length)})`, ...part)) owner.set(a.alias_id, a.source_id);
  const at = (id: string, space: string) => {
    const bySpace = out.get(id) ?? out.set(id, new Map()).get(id)!;
    return bySpace.get(space) ?? bySpace.set(space, { pages: [], items: [], memories: 0 }).get(space)!;
  };
  const all_ = [...owner.keys()];
  for (const part of chunks(all_, 500)) {
    for (const r of await all<{ source_id: string; space_id: string; slug: string }>(app.db,
      `select distinct pc.source_id, p.space_id, p.slug from page_cites pc join pages p on p.id = pc.page_id where p.visibility <> 'private' and pc.source_id in (${placeholders(part.length)})`, ...part)) {
      const e = at(owner.get(r.source_id)!, r.space_id);
      if (!e.pages.includes(r.slug)) e.pages.push(r.slug);
    }
    for (const r of await all<{ ref: string; space_id: string; title: string }>(app.db,
      `select m.ref, i.space_id, i.title from item_materials m join items i on i.id = m.item_id where m.kind = 'source' and i.status != 'cancelled' and i.visibility <> 'private' and m.ref in (${placeholders(part.length)})`, ...part))
      at(owner.get(r.ref)!, r.space_id).items.push(r.title);
  }
  // Items and memories keep their citations in a JSON list: one pass over the rows that have any.
  for (const r of await all<{ space_id: string; title: string; source_refs: string }>(app.db, "select space_id, title, source_refs from items where source_refs != '[]' and status != 'cancelled' and visibility <> 'private'"))
    for (const id of new Set(json<unknown[]>(r.source_refs, []).map(refId))) if (id && owner.has(id)) at(owner.get(id)!, r.space_id).items.push(r.title);
  for (const r of await all<{ space_id: string; source_refs: string }>(app.db, "select space_id, source_refs from memories where status = 'active' and source_refs != '[]'"))
    for (const id of new Set(json<unknown[]>(r.source_refs, []).map(refId))) if (id && owner.has(id)) at(owner.get(id)!, r.space_id).memories++;
  return out;
}

async function kbSpace(app: App, wikiSpaceId: string | undefined) {
  if (!wikiSpaceId) return undefined;
  const kb = await one<{ status: string; target_space: string | null }>(app.db, "select status, target_space from wiki_spaces where id = ?", wikiSpaceId);
  return kb?.status === "mapped" && kb.target_space ? kb.target_space : undefined;
}

/** A Feishu document's token in its address (docx / wiki / sheets …), to find the messages that link it. */
export function docToken(uri: string, meta: Record<string, unknown>) {
  return docTokens(uri)[0] ?? str(meta.documentId) ?? str(meta.token);
}

async function belongsTo(app: App, meta: Record<string, unknown>): Promise<Evidence["belongsTo"]> {
  const links = (meta.links ?? {}) as { item?: string; rule?: string };
  if (links.item) {
    const i = await one<{ space_id: string; title: string }>(app.db, "select space_id, title from items where id = ?", links.item);
    if (i) return { kind: "item", id: links.item, title: i.title, space: i.space_id };
  }
  if (links.rule) {
    const r = await one<{ space_id: string | null; name: string }>(app.db, "select space_id, name from rules where id = ?", links.rule);
    if (r?.space_id) return { kind: "rule", id: links.rule, title: r.name, space: r.space_id };
  }
  return undefined;
}

/**
 * The facts the host knows about where these sources belong (nothing judged; empty parts left out).
 * Per source only indexed lookups; citations in items and memories are one pass for the whole set.
 */
export async function archiveEvidenceFor(app: App, ids: string[], reader: Reader): Promise<Map<string, Evidence>> {
  const cited = await citationsFor(app, ids);
  const out = new Map<string, Evidence>();
  for (const id of ids) {
    const s = await getSource(app, id);
    const meta = s.meta as Record<string, unknown>;
    const e: Evidence = {};
    if (meta.wikiSpaceName || meta.wikiPath || meta.wikiSpaceId) {
      const mapped = await kbSpace(app, str(meta.wikiSpaceId));
      e.wiki = { kb: str(meta.wikiSpaceName), path: str(meta.wikiPath), parent: str(meta.wikiParentTitle), ...(mapped ? { kbSpace: mapped } : {}) };
    }
    const parent = str(meta.wikiParentNodeToken);
    if (parent) {
      // sources_wiki_parent (expression index).
      const sib = await all<{ space: string; n: number }>(app.db,
        "select space_id space, count(*) n from sources where json_extract(meta, '$.wikiParentNodeToken') = ? and deleted_at is null and id != ? group by space_id order by n desc limit 8", parent, id);
      if (sib.length) e.siblings = sib;
    }
    const c = [...(cited.get(id) ?? [])].filter(([space]) => space !== s.spaceId)
      .map(([space, v]) => ({ space, ...(v.pages.length ? { pages: v.pages.slice(0, 5) } : {}), ...(v.items.length ? { items: [...new Set(v.items)].slice(0, 5) } : {}), ...(v.memories ? { memories: v.memories } : {}) }));
    if (c.length) e.citedBy = c;
    const token = docToken(s.uri, meta);
    // lark_doc_links (src/context/sources/links/doc-links.ts), not a scan of the messages.
    const chats = token ? await seqMap(await chatsLinking(app, token), async (r) => {
      const bound = await chatBinding(app, "lark", r.chat_id);
      const chat = await one<{ space_id: string; title: string }>(app.db, "select s.space_id, s.title from lark_messages m join sources s on s.id = m.source_id where m.chat_id = ? and m.source_id is not null limit 1", r.chat_id);
      return { chat: r.chat_id, title: chat?.title ?? r.chat_id, space: bound ?? chat?.space_id ?? null, bound: !!bound, messages: r.n };
    }) : [];
    if (chats.length) e.linkedIn = chats;
    if (s.level && !s.level.inherited && s.level.by) e.attention = { level: s.level.level, by: s.level.by };
    const owner = s.kind === "work" ? await belongsTo(app, meta) : undefined;
    if (owner) e.belongsTo = owner;
    // Only what the chat is for and about; which space that is stays the archivist's call.
    const chat = s.kind === "chat" ? (await chatFacts(app, s, reader)).facts : [];
    if (chat.length) e.chatProfile = chat.map((f) => ({ aspect: f.aspect, ...(f.topic ? { topic: f.topic } : {}), text: f.text, refs: f.refs.slice(0, 2) }));
    out.set(id, e);
  }
  return out;
}
/** Keep the full fingerprint for the nightly sweep, but only show the model
 * the clues that belong to spaces it may read in this run. */
export function visibleEvidence(e: Evidence, spaces: string[] | null) {
  if (!spaces) return e;
  const visible = new Set(spaces);
  const result: Evidence = { ...e };
  if (e.wiki?.kbSpace && !visible.has(e.wiki.kbSpace)) {
    const { kbSpace, ...own } = e.wiki;
    result.wiki = own;
  }
  if (e.belongsTo && !visible.has(e.belongsTo.space)) delete result.belongsTo;
  if (e.siblings) result.siblings = e.siblings.filter(s => visible.has(s.space));
  if (e.citedBy) result.citedBy = e.citedBy.filter(s => visible.has(s.space));
  if (e.linkedIn) result.linkedIn = e.linkedIn.filter(s => s.space && visible.has(s.space));
  return result;
}

export async function archiveEvidence(app: App, id: string, reader: Reader): Promise<Evidence> {
  return visibleEvidence((await archiveEvidenceFor(app, [id], reader)).get(id)!, reader.scope);
}

/**
 * The cheap part of the evidence, as a fingerprint: the other spaces citing it, the spaces its
 * folder's documents went to, the space its knowledge base is filed under. A source is judged
 * again only when this changed since it was last judged ("" when nothing points elsewhere).
 * The nightly check computes the same thing from its maps (fingerprintOf).
 */
function fingerprintOf(own: string, homes: Set<string>, cites: Iterable<string>, sib: Iterable<string>, kb: string | undefined) {
  const away = (xs: Iterable<string>) => [...new Set(xs)].filter((x) => !homes.has(x) && x !== own).sort();
  const c = away(cites);
  const s = away(sib);
  const k = away(kb ? [kb] : []);
  if (!c.length && !s.length && !k.length) return "";
  return JSON.stringify({ cites: c, sib: s, kb: k });
}
export async function evidenceFingerprint(app: App, id: string, e: Evidence): Promise<string> {
  const s = await getSource(app, id);
  return fingerprintOf(s.spaceId, new Set(await homeSpaces(app)), (e.citedBy ?? []).map((c) => c.space), (e.siblings ?? []).map((x) => x.space), e.wiki?.kbSpace);
}
/** Recorded when the archivist is handed a source: what it was judged with. */
export async function noteJudged(app: App, id: string, e: Evidence) {
  await run(app.db, "insert into archive_evidence(source_id, fingerprint, at) values(?,?,?) on conflict(source_id) do update set fingerprint = excluded.fingerprint, at = excluded.at", id, await evidenceFingerprint(app, id, e), now());
}

// ---- the queue ------------------------------------------------------------------

/** Priorities: lower first. */
export const PRIORITY = { unreachable: 0, citedByPage: 0, cited: 1, knowledgeBase: 1, siblings: 2, context: 3 } as const;

/** Sources in the owner's personal spaces that the archivist may judge again (not pinned by hand, a binding or a rule). */
function eligibleSql(homes: string[], alias = "s") {
  return `${alias}.deleted_at is null and ${alias}.visibility <> 'private' and ${alias}.space_id in (${placeholders(homes.length)}) and ${alias}.kind not in (${NOT_ARCHIVED.map((k) => `'${k}'`).join(",")})
    and not (${alias}.kind = 'chat' and coalesce(json_extract(${alias}.meta, '$.chatKind'), json_extract(${alias}.meta, '$.chatMode'), '') = 'p2p')
    and not exists (select 1 from source_routes r where r.source_id = ${alias}.id and (r.mode in ('manual', 'binding', 'rule') or r.pending = 1))`;
}
export async function isEligible(app: App, id: string) {
  const homes = await homeSpaces(app);
  return !!homes.length && !!await one(app.db, `select 1 from sources s where s.id = ? and ${eligibleSql(homes)}`, id, ...homes);
}

const QUEUE_SQL = `insert into archive_recheck(source_id, reason, priority, queued_at) values(?,?,?,?)
  on conflict(source_id) do update set reason = case when excluded.priority < archive_recheck.priority then excluded.reason else archive_recheck.reason end,
    priority = min(archive_recheck.priority, excluded.priority)`;
/** Put sources in the queue (an earlier, more urgent entry stays). Returns how many are queued now. */
export async function queueRecheck(app: App, ids: string[], reason: string, priority: number) {
  let n = 0;
  return withinTx(app.db, async () => {
    for (const id of new Set(ids)) {
      if (!await isEligible(app, id)) continue;
      await run(app.db, QUEUE_SQL, id, reason, priority, now());
      n++;
    }
    return n;
  });
}

/** What the spaces and enabled archive rules say now: a change means everything kept may be judged differently. */
async function contextHash(app: App) {
  const spaces = await all(app.db, "select id, name, description, parent_id from spaces where kind not in ('personal', 'worktree') order by id");
  const rules = (await listArchiveRules(app)).filter((r) => r.enabled).map((r) => ({ t: r.target, c: r.conditions }));
  return sha256(JSON.stringify({ spaces, rules }));
}

type Clock = { tick: () => Promise<void>; over: () => boolean; progress: (phase: string, done: number, total: number) => void };
const PAGE = 1000;

/** Rows of `sql` (which ends in `rowid > ? order by rowid limit ?` and selects `rowid`), a page at a time, yielding between pages. */
async function scan<T extends { rowid: number }>(app: App, clock: Clock, sql: string, params: unknown[], each: (r: T) => void) {
  let after = 0;
  for (;;) {
    const rows = await all<T>(app.db, sql, ...(params as string[]), after, PAGE);
    for (const r of rows) each(r);
    await clock.tick();
    if (rows.length < PAGE) return;
    after = rows.at(-1)!.rowid;
  }
}

/**
 * Find sources with new evidence and queue them. The maps (who cites what from which space, where
 * each folder's documents went, where each knowledge base is filed) are built with a few paged set
 * queries; each kept source's fingerprint is then computed in memory and compared with the one it
 * was last judged with. A change of spaces or rules queues everything kept, last in line (the first
 * check only records the state).
 */
export async function collectRecheck(app: App, clock: Clock = freeClock(), defer?: Set<string>) {
  const homes = await homeSpaces(app);
  const counts = { citedByPage: 0, cited: 0, knowledgeBase: 0, siblings: 0, context: 0 };
  if (!homes.length || !(await businessSpaces(app)).length) return counts;
  const homeSet = new Set(homes);
  clock.progress("收集旁证", 0, 0);
  // Kept sources: the only ones that can be queued.
  const kept = await all<{ id: string; space_id: string; kind: string; chat: string | null; p: string | null; kb: string | null }>(app.db,
    `select s.id, s.space_id, s.kind, json_extract(s.meta, '$.chatId') chat, json_extract(s.meta, '$.wikiParentNodeToken') p, json_extract(s.meta, '$.wikiSpaceId') kb from sources s where ${eligibleSql(homes)}`, ...homes);
  await clock.tick();
  const keptIds = new Set(kept.map((k) => k.id));
  const alias = new Map((await all<{ alias_id: string; source_id: string }>(app.db, "select alias_id, source_id from source_aliases")).map((a) => [a.alias_id, a.source_id]));
  const resolve = (id: string | undefined) => (id ? (alias.get(id) ?? id) : undefined);
  // Who cites each kept source, from which space, and how (page / item or memory).
  const byPage = new Map<string, Set<string>>();
  const byOther = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, id: string | undefined, space: string) => {
    if (!id || !keptIds.has(id) || homeSet.has(space)) return;
    (m.get(id) ?? m.set(id, new Set()).get(id)!).add(space);
  };
  const pageSpace = new Map((await all<{ id: string; space_id: string }>(app.db, "select id, space_id from pages")).map((p) => [p.id, p.space_id]));
  await scan<{ rowid: number; page_id: string; source_id: string }>(app, clock, "select rowid, page_id, source_id from page_cites where rowid > ? order by rowid limit ?", [], (r) => {
    const sp = pageSpace.get(r.page_id);
    if (sp) add(byPage, resolve(r.source_id), sp);
  });
  await scan<{ rowid: number; space_id: string; source_refs: string }>(app, clock,
    "select rowid, space_id, source_refs from items where source_refs != '[]' and status != 'cancelled' and rowid > ? order by rowid limit ?", [],
    (r) => { for (const ref of json<unknown[]>(r.source_refs, [])) add(byOther, resolve(refId(ref)), r.space_id); });
  await scan<{ rowid: number; space_id: string; source_refs: string }>(app, clock,
    "select rowid, space_id, source_refs from memories where status = 'active' and source_refs != '[]' and rowid > ? order by rowid limit ?", [],
    (r) => { for (const ref of json<unknown[]>(r.source_refs, [])) add(byOther, resolve(refId(ref)), r.space_id); });
  for (const r of await all<{ ref: string; space_id: string }>(app.db, "select m.ref, i.space_id from item_materials m join items i on i.id = m.item_id where m.kind = 'source' and i.status != 'cancelled'"))
    add(byOther, resolve(r.ref), r.space_id);
  await clock.tick();
  // Where each knowledge-base folder's documents are (sources_wiki_parent), and where each knowledge base is filed.
  const folders = new Map<string, Set<string>>();
  for (const r of await all<{ p: string; space_id: string }>(app.db,
    "select distinct json_extract(meta, '$.wikiParentNodeToken') p, space_id from sources where json_extract(meta, '$.wikiParentNodeToken') is not null and deleted_at is null")) {
    if (!homeSet.has(r.space_id)) (folders.get(r.p) ?? folders.set(r.p, new Set()).get(r.p)!).add(r.space_id);
  }
  const kbs = new Map((await all<{ id: string; target_space: string }>(app.db, "select id, target_space from wiki_spaces where status = 'mapped' and target_space is not null")).map((k) => [k.id, k.target_space]));
  // 超过当晚额度后，只有规则和会话、知识库、目录的绑定还会改变归属。
  if (defer && !(await listArchiveRules(app)).some(r => r.enabled)) {
    const dirs = new Set((await all<{ wiki_space_id: string }>(app.db, "select distinct wiki_space_id from wiki_node_homes")).map(r => r.wiki_space_id));
    for (const k of kept) {
      if (!k.chat && (k.kind !== "doc" || !k.kb || (!kbs.has(k.kb) && !dirs.has(k.kb)))) defer.add(k.id);
    }
  }
  const judged = new Map((await all<{ source_id: string; fingerprint: string }>(app.db, "select source_id, fingerprint from archive_evidence")).map((r) => [r.source_id, r.fingerprint]));
  const queued = new Set((await all<{ source_id: string }>(app.db, "select source_id from archive_recheck")).map((r) => r.source_id));
  await clock.tick();

  const reasons: Record<keyof typeof counts, string> = {
    citedByPage: "被其他空间的 Wiki 页面引用", cited: "被其他空间的事项或记忆引用", knowledgeBase: "所在的飞书知识库已归入业务空间", siblings: "同一目录的文档已归入业务空间", context: "空间或归档规则有变化",
  };
  const toQueue: [string, keyof typeof counts][] = [];
  kept.forEach((k) => {
    if (queued.has(k.id)) return;
    const pages = byPage.get(k.id) ?? new Set<string>();
    const other = byOther.get(k.id) ?? new Set<string>();
    const sib = (k.p && folders.get(k.p)) || new Set<string>();
    const kb = k.kb ? kbs.get(k.kb) : undefined;
    const fp = fingerprintOf(k.space_id, homeSet, [...pages, ...other], sib, kb);
    if (!fp || fp === (judged.get(k.id) ?? "")) return;
    const why = pages.size ? "citedByPage" : other.size ? "cited" : kb && !homeSet.has(kb) ? "knowledgeBase" : "siblings";
    toQueue.push([k.id, why]);
  });
  await enqueue(app, clock, toQueue.map(([id, why]) => [id, reasons[why], PRIORITY[why]]));
  for (const [, why] of toQueue) counts[why]++;
  const ctx = await contextHash(app);
  const before = (await one<{ value: string }>(app.db, "select value from kv where key = 'archive_context'"))?.value;
  if (before !== ctx) {
    await run(app.db, "insert into kv(key, value) values('archive_context', ?) on conflict(key) do update set value = excluded.value", ctx);
    if (before) {
      const fresh = new Set(toQueue.map(([id]) => id));
      const rest = kept.filter((k) => !queued.has(k.id) && !fresh.has(k.id)).map((k) => k.id);
      await enqueue(app, clock, rest.map((id) => [id, reasons.context, PRIORITY.context]));
      counts.context = rest.length;
    }
  }
  return counts;
}
/** Queue entries in transactions of a few hundred, yielding between them. */
async function enqueue(app: App, clock: Clock, entries: [string, string, number][]) {
  for (const part of chunks(entries, 100)) {
    await tx(app.db, async () => { for (const [id, reason, priority] of part) await run(app.db, QUEUE_SQL, id, reason, priority, now()); });
    await clock.tick();
  }
}

/**
 * Working files in the owner's personal space that belong to an item or a rule of a business space
 * go there (no model involved). A file the owner put back stays.
 */
export async function followWorkFiles(app: App, clock: Clock = freeClock()) {
  const homes = await homeSpaces(app);
  if (!homes.length) return 0;
  let moved = 0;
  const rows = await all<{ id: string; meta: string }>(app.db,
    `select s.id, s.meta from sources s where s.space_id in (${placeholders(homes.length)}) and s.kind = 'work' and s.deleted_at is null
       and (json_extract(s.meta, '$.links.item') is not null or json_extract(s.meta, '$.links.rule') is not null)
       and not exists (select 1 from source_routes r where r.source_id = s.id and r.mode = 'manual')`, ...homes);
  for (const r of rows) {
    if (clock.over()) break;
    const owner = await belongsTo(app, json(r.meta, {}));
    if (!owner || homes.includes(owner.space) || (await findSpace(app, owner.space))?.kind === "worktree") continue;
    try {
      await moveWorkFile(app, r.id, owner.space, `跟着${owner.kind === "item" ? "事项" : "规则"}「${owner.title}」`, "follow");
      moved++;
    } catch (e) {
      console.warn(`[omem] 工作文件 ${r.id} 没能跟着${owner.kind === "item" ? "事项" : "规则"}移走：${(e as Error).message}`);
    }
    await clock.tick();
  }
  return moved;
}

/** Documents of filed knowledge bases the nightly check brings home by itself; more than this waits for the owner. */
const KB_HOME_NIGHTLY = 50;
export type SweepReport = { at: string; followed: number; kbHome?: { moved: number; merged: number; failed: number; waiting?: number }; found: Awaited<ReturnType<typeof collectRecheck>>; byRule: number; queued: number; left: number; links: { read: number; complete: boolean }; ms: number; stopped: boolean };
export type SweepProgress = { running: boolean; phase: string; done: number; total: number; startedAt: string };

/** How long one check may run before it stops and leaves the rest for next time. */
export const SWEEP_MAX_MS = 5 * 60_000;
/** Older messages read for document links per check (src/context/sources/links/doc-links.ts), a share of the time. */
const LINK_SHARE = 0.4;

function freeClock(maxMs = SWEEP_MAX_MS, onProgress?: (p: Omit<SweepProgress, "running" | "startedAt">) => void): Clock {
  const tick = yielder();
  const start = performance.now();
  return { tick, over: () => performance.now() - start > maxMs, progress: (phase, done, total) => onProgress?.({ phase, done, total }) };
}

let current: Promise<SweepReport> | null = null;
let currentStart = "";
const PROGRESS = "archive_sweep_progress";

/**
 * The nightly check (and “现在检查”): working files follow their item or rule, older messages are
 * read for document links (a batch), sources with new evidence are queued, and up to `budget` of the
 * queue go to the archivist (most urgent first). A queued source an archive rule or binding now
 * decides is moved without counting against the budget. With nothing to judge no run starts. One at
 * a time: a second call waits for the one running. Yields to the event loop throughout; past
 * `maxMs` it stops and the next check carries on (the queue and the link cursor are kept).
 */
export function sweepHoming(app: App, opts: { budget?: number; maxMs?: number } = {}): Promise<SweepReport> {
  if (current) return current;
  currentStart = now();
  current = dbTurn(() => runSweep(app, opts)).finally(() => {
    current = null;
  });
  return current;
}
/** Start a check in the background (HTTP, schedule); false when one is already running. */
export async function startSweep(app: App, opts: { budget?: number; maxMs?: number } = {}) {
  const started = !current;
  // It is the one running from here on, before anything is waited for.
  void sweepHoming(app, opts).catch((e) => console.warn("[omem] 个人空间归位巡检失败：", (e as Error).message));
  await dbBegun();
  return { started, progress: await sweepProgress(app) };
}
export async function sweepProgress(app: App): Promise<SweepProgress | null> {
  const p = json<Omit<SweepProgress, "running"> | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", PROGRESS))?.value, null);
  return p ? { ...p, running: !!current } : null;
}

async function runSweep(app: App, opts: { budget?: number; maxMs?: number }): Promise<SweepReport> {
  const budget = opts.budget ?? app.config.archive.nightly;
  const maxMs = opts.maxMs ?? SWEEP_MAX_MS;
  const start = performance.now();
  let lastWrite = 0;
  const save = async (phase: string, done: number, total: number) => {
    const t = performance.now();
    if (t - lastWrite < 500 && done !== total) return;
    lastWrite = t;
    await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", PROGRESS, JSON.stringify({ phase, done, total, startedAt: currentStart }));
  };
  const clock = freeClock(maxMs, (p) => dbLater(() => save(p.phase, p.done, p.total)));
  await save("工作文件", 0, 0);
  const followed = await followWorkFiles(app, clock);
  // Documents of filed knowledge bases that sit elsewhere go to their knowledge base's space: the
  // owner's own decision (kb-home.ts), no judgement needed.
  await save("知识库的文档归位", 0, 0);
  let kbHome: SweepReport["kbHome"];
  if (app.config.archive.autoMove) {
    // The nightly trickle only: a large backlog (the first time, a knowledge base newly filed) waits for the owner's own 收回 on the knowledge-base page.
    const { rehomeKb } = await import("./kb-home.ts");
    const plan = await rehomeKb(app, { dryRun: true }).catch(() => null);
    const waiting = plan ? plan.moved + plan.merged : 0;
    const r = waiting && waiting <= KB_HOME_NIGHTLY ? await rehomeKb(app, { dryRun: false }).catch((e) => void console.warn("[omem] 知识库归位失败：", (e as Error).message)) : null;
    kbHome = r ? { moved: r.moved, merged: r.merged, failed: r.failed.length } : { moved: 0, merged: 0, failed: 0, ...(waiting ? { waiting } : {}) };
  }
  // Older messages' document links: a share of the time, a batch at a time.
  let read = 0;
  await save("读消息里的文档链接", 0, 0);
  while (!await docLinksComplete(app) && performance.now() - start < maxMs * LINK_SHARE) {
    const n = await backfillDocLinks(app, 500);
    read += n;
    await save("读消息里的文档链接", read, 0);
    await clock.tick();
    if (!n) break;
  }
  const defer = new Set<string>();
  const found = clock.over() ? { citedByPage: 0, cited: 0, knowledgeBase: 0, siblings: 0, context: 0 } : await collectRecheck(app, clock, defer);
  let byRule = 0;
  const chosen: { id: string; space: string; reason: string }[] = [];
  const rows = await all<{ source_id: string; reason: string }>(app.db, "select source_id, reason from archive_recheck order by priority, queued_at limit 1000");
  let i = 0;
  for (const q of rows) {
    if (clock.over()) break;
    await save("交给归档判断", ++i, rows.length);
    await clock.tick();
    if (chosen.length >= budget && defer.has(q.source_id)) continue;
    if (!await isEligible(app, q.source_id)) {
      await run(app.db, "delete from archive_recheck where source_id = ?", q.source_id);
      continue;
    }
    const s = await getSource(app, q.source_id);
    const p = await prepareArchive(app, { ...s, text: await sourceText(app, s.id), archive: true });
    if (p && (p.mode === "rule" || p.mode === "binding") && p.input.spaceId !== s.spaceId) {
      try {
        await fileSource(app, s.id, p.input.spaceId, p.reason, p.mode, p.ruleId);
        byRule++;
      } catch (e) {
        console.warn(`[omem] 材料 ${s.id} 按规则归档失败：${(e as Error).message}`);
        await run(app.db, "delete from archive_recheck where source_id = ?", q.source_id);
      }
      continue;
    }
    if (chosen.length >= budget) continue;
    chosen.push({ id: s.id, space: s.spaceId, reason: q.reason });
  }
  // Handed over in one transaction (one commit, not two per source).
  await tx(app.db, async () => {
    for (const c of chosen) {
      await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, pending) values(?,?,'fallback',?,1)
        on conflict(source_id) do update set pending = 1, decision_hash = null, mode = 'fallback', reason = excluded.reason`, c.id, c.space, `${REJUDGE}：${c.reason}`);
      await run(app.db, "delete from archive_recheck where source_id = ?", c.id);
      await queueArchive(app, c.id, { soon: true });
    }
  });
  const queued = chosen.length;
  // Waiting to be judged and held by no 整理 (sources/archive.ts adoptPending).
  await adoptPending(app);
  const left = (await one<{ n: number }>(app.db, "select count(*) n from archive_recheck"))!.n;
  const report: SweepReport = { at: now(), followed, ...(kbHome ? { kbHome } : {}), found, byRule, queued, left, links: { read, complete: await docLinksComplete(app) }, ms: Math.round(performance.now() - start), stopped: clock.over() };
  await run(app.db, "insert into kv(key, value) values('archive_sweep_last', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(report));
  await save("完成", 1, 1);
  return report;
}

// ---- where a working file goes ---------------------------------------------------

/**
 * The business space the work of a run (or the line it belongs to) is about: the items it was given
 * or touched, the conversation or bound chat it answers in, the rule that started it. Only asked
 * when the run works in the owner's personal space; null when nothing, or more than one space, is named.
 */
export async function matterSpace(app: App, runId: string, current: string): Promise<{ space: string; why: string } | null> {
  const homes = await homeSpaces(app);
  if (!homes.includes(current)) return null;
  const found = new Map<string, string>();
  const note = async (space: string | null | undefined, why: string) => {
    if (!space || homes.includes(space) || found.has(space)) return;
    const sp = await findSpace(app, space);
    if (sp && sp.kind !== "worktree") found.set(space, why);
  };
  const runs = [...new Set([runId, await lineRoot(app, runId)].filter((x): x is string => !!x))];
  for (const r of runs) {
    for (const k of await scopeOf(app, r)) {
      if (k.kind === "item") {
        const i = await one<{ space_id: string; title: string }>(app.db, "select space_id, title from items where id = ?", k.key);
        await note(i?.space_id, `事项「${i?.title}」`);
      } else if (k.kind === "conversation") {
        const c = await one<{ space_id: string; title: string }>(app.db, "select space_id, title from conversations where id = ?", k.key);
        await note(c?.space_id, `会话「${c?.title || k.key}」`);
      } else if (k.kind === "chat") await note(await chatBinding(app, "lark", k.key), "所在群绑定的空间");
    }
    const rule = json<{ rule?: { id?: string } }>((await one<{ input: string }>(app.db, "select input from runs where id = ?", r))?.input, {}).rule?.id;
    if (rule) {
      const ru = await one<{ space_id: string | null; name: string }>(app.db, "select space_id, name from rules where id = ?", rule);
      await note(ru?.space_id, `规则「${ru?.name ?? rule}」`);
    }
  }
  if (found.size !== 1) return null;
  const [space, why] = [...found][0];
  return { space, why };
}

// ---- the owner's view -------------------------------------------------------------

export type MovedEntry = { moveId: number; sourceId: string; title: string; kind: string; from: string; to: string; now: string; reason: string; mode: string | null; at: string; detail: Evidence; returnable: boolean };

/** Automatic moves out of the owner's personal spaces, the archivist's open questions, the queue. All indexed, bounded. */
export async function homingOverview(app: App, opts: { limit?: number } = {}) {
  const homes = await homeSpaces(app);
  const limit = opts.limit ?? 100;
  const inHomes = `(${placeholders(homes.length)})`;
  const moved: MovedEntry[] = homes.length
    ? (await all<{ id: number; source_id: string; from_space: string; to_space: string; reason: string; at: string; mode: string | null; detail: string; title: string; kind: string; cur: string; later: number }>(app.db,
      `select m.id, m.source_id, m.from_space, m.to_space, m.reason, m.at, coalesce(m.mode, r.mode) mode, m.detail, s.title, s.kind, s.space_id cur,
          exists (select 1 from source_moves l where l.source_id = m.source_id and l.id > m.id) later
         from source_moves m join sources s on s.id = m.source_id left join source_routes r on r.source_id = m.source_id
         where m.from_space in ${inHomes} and m.to_space not in ${inHomes} and s.deleted_at is null and coalesce(m.mode, r.mode, '') in ('ai', 'rule', 'binding', 'follow')
         order by m.id desc limit ?`, ...homes, ...homes, limit))
      .map((r) => ({ moveId: r.id, sourceId: r.source_id, title: r.title, kind: r.kind, from: r.from_space, to: r.to_space, now: r.cur, reason: r.reason, mode: r.mode, at: r.at, detail: json(r.detail, {}),
        // Only the latest move of a source, while it is still there.
        returnable: r.cur === r.to_space && !r.later }))
    : [];
  const undecided = homes.length
    ? (await all<{ id: string; title: string; space_id: string; reason: string; verdict: string; suggested: string; hash: string }>(app.db,
      `select s.id, s.title, s.space_id, r.reason, r.verdict, r.suggested, s.hash from source_routes r join sources s on s.id = r.source_id
         where r.verdict in ('unsure', 'proposed') and r.mode != 'manual' and s.space_id in ${inHomes} and s.deleted_at is null order by s.updated_at desc limit 300`, ...homes))
      .map((r) => ({ id: r.id, title: r.title, space: r.space_id, reason: r.reason, verdict: r.verdict, suggested: json<string[]>(r.suggested, []), hash: r.hash }))
    : [];
  const queue = await all<{ priority: number; n: number }>(app.db, "select priority, count(*) n from archive_recheck group by priority order by priority");
  const last = json<SweepReport | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'archive_sweep_last'"))?.value, null);
  return { moved, brought: await broughtIn(app, (await hostAccount(app)).userId), undecided, queue, last, progress: await sweepProgress(app), settings: app.config.archive };
}

/** Pin a source where it is: neither rules, the archivist nor the nightly check move it again. */
export async function pinHere(app: App, id: string, reason: string) {
  const s = await getSource(app, id);
  await run(app.db, `insert into source_routes(source_id, origin_space, mode, reason, decision_hash, pending) values(?,?,'manual',?,?,0)
    on conflict(source_id) do update set mode = 'manual', reason = excluded.reason, rule_id = null, decision_hash = excluded.decision_hash, pending = 0, verdict = null, suggested = '[]'`, id, s.spaceId, reason, s.hash);
  await run(app.db, "delete from archive_recheck where source_id = ?", id);
}

async function moveTo(app: App, id: string, target: string, reason: string): Promise<string> {
  const s = await getSource(app, id);
  if (s.spaceId === target) return await pinHere(app, id, reason), id;
  if (s.kind === "work") {
    await moveWorkFile(app, id, target, reason);
    await pinHere(app, id, reason);
  } else return (await fileSource(app, id, target, reason)).id;
  return id;
}

export const lastMove = (app: App, id: string) =>
  one<{ from_space: string; to_space: string }>(app.db, "select from_space, to_space from source_moves where source_id = ? order by id desc limit 1", id);

/** Undo an automatic move: back where it came from, and kept there from now on. The callers check who asks. */
export async function returnSource(app: App, id: string) {
  const s = await getSource(app, id);
  const m = await lastMove(app, id);
  if (!m) throw new HttpError(409, "这份材料没有移动记录，看不出它原来在哪个空间");
  if (m.to_space !== s.spaceId || m.from_space === s.spaceId) throw new HttpError(409, "这份材料最近没有被移动过，或已经不在移去的空间");
  return getSource(app, await moveTo(app, id, m.from_space, "本人移回：就留在这里"));
}

export type Brought = { sourceId: string; title: string; kind: string; space: string; from: string; person: string; at: string; reason: string };
/**
 * What was filed by itself (a rule, a binding, a judgement: nobody's hand) out of someone else's personal space into
 * this person's, and is still there, newest first; `id`: only this one. Being judged again and left in place is
 * recorded like a move and is none. Whoever may edit it where it is gives it back alone (`giveBack`), though they may
 * do nothing in the other's space; from a team's space its person takes it back themselves (member-moves.ts).
 */
export async function broughtIn(app: App, userId: string, id = ""): Promise<Brought[]> {
  return seqMap(await all<Omit<Brought, "person"> & { owner: string }>(app.db,
    `select m.source_id "sourceId", s.title, s.kind, m.to_space "space", m.from_space "from", p.owner_id owner, m.at, m.reason
      from source_moves m join sources s on s.id = m.source_id and s.space_id = m.to_space join spaces p on p.id = m.from_space join spaces h on h.id = m.to_space
        left join source_routes r on r.source_id = m.source_id
      where h.kind = 'personal' and h.owner_id = ? and (? = '' or m.source_id = ?) and p.kind = 'personal' and p.owner_id <> h.owner_id and s.deleted_at is null
        and coalesce(m.mode, r.mode, '') in ('ai', 'rule', 'binding', 'fallback', 'follow')
        and not exists (select 1 from source_moves l where l.source_id = m.source_id and l.id > m.id and l.from_space <> l.to_space)
      order by m.id desc limit 200`, userId, id, id), async ({ owner, ...b }) => ({ ...b, person: await nameForOthers(app, owner) }));
}

/** The same for one source, wherever it is. */
export async function broughtHere(app: App, id: string): Promise<Brought | undefined> {
  const holder = await personalSpaceOwner(app, (await getSource(app, id)).spaceId);
  return holder ? (await broughtIn(app, holder, id))[0] : undefined;
}

/** In someone's own personal space again: nothing captured elsewhere is written into it any more, and only they read it there. */
export async function settleAtHome(app: App, id: string, own: string) {
  await run(app.db, "delete from source_locations where source_id = ? and origin_space != ?", id, own);
  // Where its captures come from (intake/archive.ts finishArchive leads that place here again).
  await run(app.db, "update source_routes set origin_space = ? where source_id = ?", own, id);
  // Only its owner reads their personal space; checking Feishu there would lock them out once disconnected.
  await run(app.db, "update sources set visibility = 'space' where id = ? and visibility = 'lark-access'", id);
}

/** Back to the person it was taken from (`broughtIn`), and kept there. `by` no longer sees it: the record says who gave whom which one. */
export async function giveBack(app: App, b: Brought, by: string) {
  const id = await moveTo(app, b.sourceId, b.from, "还给原来的人，就留在这里");
  await settleAtHome(app, id, b.from);
  await audit(app, by, "source.give_back", `src:${id}`, { title: b.title, from: b.space, to: b.from });
  return getSource(app, id);
}

/** The owner files sources by hand (into a space, or keeps them where they are); each one pinned. Yields between sources. */
export async function assignSources(app: App, ids: string[], target: string) {
  const sp = await findSpace(app, target);
  if (!sp) throw new HttpError(404, `空间不存在：${target}`);
  if (sp.kind === "worktree") throw new HttpError(400, "不能放进临时工作区");
  const tick = yielder();
  const out: { id: string; ok: boolean; error?: string }[] = [];
  for (const id of ids) {
    try {
      const s = await getSource(app, id);
      if (s.deletedAt) throw new HttpError(409, "材料已删除");
      if (NOT_ARCHIVED.includes(s.kind) && s.kind !== "work") throw new HttpError(400, "代码、对话和活动由所属工作区管理");
      await moveTo(app, id, target, s.spaceId === target ? "本人确认放在这里" : "本人指定空间");
      out.push({ id, ok: true });
    } catch (e) {
      out.push({ id, ok: false, error: (e as Error).message });
    }
    await tick();
  }
  return out;
}

/** For the archive run: who is being judged again and why (the route's reason), shown with the evidence. */
export async function previousJudgement(app: App, id: string) {
  const r = await sourceRoute(app, id);
  return r?.reason?.startsWith(REJUDGE) ? r.reason : undefined;
}

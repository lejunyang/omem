import { capabilityAccess, spacesWithCapability, type Capability } from "./capabilities.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, dbTurn } from "../../core/db.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { seqEvery, seqFilter } from "../../core/seq.ts";
import { findSpace } from "../../core/spaces.ts";
import { can, hasAllSpaces, isOwner, itemTargets, spacePredicate, spacesWith } from "./permissions.ts";
import { docAccessOf } from "./visibility/doc-access.ts";
import { hiddenPrivate, isHiddenPrivate, privateFilter, withoutPrivate } from "./visibility/private.ts";

/**
 * Who may see a source beyond its space (docs/v2/kernel/multi-user.md, “材料级可见性”):
 *
 * - `restricted`: only the people recorded in source_viewers, the space's managers and the owner — a
 *   private chat put into a project space, say.
 * - A space with `settings.larkAccess` (“按来源权限过滤”): a Feishu document there is seen in full only
 *   by those Feishu says may view it, asked with their own connection and kept for a day
 *   (`source_access`); without a connection, not at all. Search shows such a hit's title only until
 *   the person's access is known.
 * - `private` (“仅私下”): only the person whose personal space it is in, the owner not among the others who
 *   may see it, and only while the answer stays with them (visibility/private.ts, also for memories, pages
 *   and items).
 * - `lark-access`: the same check as the document's own property, whatever its space's setting — a
 *   member's document filed into a team space when they asked for that (sources/member-homing.ts),
 *   or one a manager set so.
 *
 * None of them ever leaves this server (core/federation.ts) or goes into a share link (core/shares.ts).
 */
const DAY_MS = 86400_000;

type Row = { id: string; space_id: string; kind: string; visibility: string; meta: string; uri: string };
const rowOf = (app: App, id: string) => one<Row>(app.db, "select id, space_id, kind, visibility, meta, uri from sources where id = ?", id);

/** What Feishu's permission calls want as `type` for a document: the wiki node's object type, else read off its link. */
export async function docObjType(app: App, token: string, uri: string) {
  const known = (await one<{ t: string | null }>(app.db, "select obj_type t from wiki_nodes where obj_token = ? and obj_type is not null limit 1", token))?.t;
  if (known) return known;
  const path = /\/(docx|docs|doc|sheets|base|bitable|mindnotes|slides|file)\//.exec(uri)?.[1];
  return ({ docs: "doc", sheets: "sheet", base: "bitable", mindnotes: "mindnote" } as Record<string, string>)[path ?? ""] ?? path ?? "docx";
}

/** Someone with a Feishu identity here (bot alias, or seen by lark-cli under their email). */
export async function hasFeishuIdentity(app: App, userId: string) {
  return !!await one(app.db, `select 1 from identities where user_id = ? and channel = 'lark'
    union select 1 from lark_people p where p.user_id = ? or (p.email is not null and p.email = (select email from users where id = ?))`, userId, userId, userId);
}
const larkAccessSpace = async (app: App, spaceId: string) => !!(await findSpace(app, spaceId))?.settings.larkAccess;
const docToken = (r: Row) => (r.kind === "doc" ? (json<{ documentId?: string }>(r.meta, {}).documentId ?? null) : null);
export const docLinkOpen = async (app: App, token: string) =>
  !!await one(app.db, "select 1 from lark_doc_public where token = ? and open = 1", token);
/** Read in full only by those Feishu lets view it: the space's setting, or the document's own. */
const feishuDecides = async (app: App, r: Row) => !!docToken(r) && (r.visibility === "lark-access" || await larkAccessSpace(app, r.space_id));
export type Visibility = "space" | "restricted" | "lark-access" | "private";

/** “仅私下” is the person's own setting, with what follows from it (context/shared/range.ts). */
export async function setVisibility(app: App, sourceId: string, visibility: Exclude<Visibility, "private">, viewers: string[] = []) {
  const r = await rowOf(app, sourceId);
  if (!r) throw new HttpError(404, "材料不存在");
  if (r.visibility === "private") throw new HttpError(409, "这份材料设成了仅私下，先改成“跟着我”");
  if (visibility === "lark-access" && !docToken(r)) throw new HttpError(400, "只有飞书文档能按飞书权限显示");
  await run(app.db, "update sources set visibility = ? where id = ?", visibility, sourceId);
  for (const v of viewers) await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,'granted',?) on conflict(source_id,user_id) do nothing", sourceId, v, now());
}
export const viewersOf = async (app: App, sourceId: string) => (await all<{ user_id: string }>(app.db, "select user_id from source_viewers where source_id = ?", sourceId)).map((r) => r.user_id);

/** SQL for the restricted flag and “仅私下” on a list of sources already scoped by space.
 * Work files and chats have no additional external document permission to check. */
export async function restrictedSourceFilter(app: App, userId: string) {
  const restricted = await restrictedFlag(app, userId), own = await privateFilter(app, userId, "sources");
  return { sql: `${own.sql} and ${restricted.sql}`, params: [...own.params, ...restricted.params] };
}

/** Its restricted part alone: “仅私下” is not asked of an original read through a live share entry (sourceVisibleViaEntry). */
export async function restrictedFlag(app: App, userId: string): Promise<{ sql: string; params: string[] }> {
  const manages = await spacesWith(app, userId, "space.manage");
  if (!manages) return { sql: "1", params: [] };
  // The owner's unqualified catalog also uses this filter for totals and pagination.
  if (await isOwner(app, userId)) return spacePredicate(manages, "sources.space_id");
  return {
    sql: "(sources.visibility != 'restricted' or sources.space_id in (select value from json_each(?)) or exists (select 1 from source_viewers v where v.source_id=sources.id and v.user_id=?))",
    params: [JSON.stringify(manages), userId],
  };
}

/** The Feishu check answered “may view” (not “no”, not unknown), on `sources` joined with its space as `spaces`. */
async function feishuAllowsSql(app: App, userId: string) {
  return { sql: `((coalesce(json_extract(spaces.settings,'$.larkAccess'),0)=0 and sources.visibility!='lark-access') or sources.kind!='doc'
      or coalesce(json_extract(sources.meta,'$.documentId'),'')=''
      or (?=1 and exists(select 1 from lark_doc_public p where p.token=json_extract(sources.meta,'$.documentId') and p.open=1))
      or exists(select 1 from source_access a where a.source_id=sources.id and a.user_id=? and a.allowed=1 and a.checked_at>?))`,
  params: [Number(await hasFeishuIdentity(app, userId)), userId, new Date(Date.now() - DAY_MS).toISOString()] };
}

/** Only sources with known access. A joint read also checks both readers' space capabilities.
 * A single reader's space scope is checked by the caller. Select before LIMIT to get accurate counts. */
export async function readableSourceQuery(app: App, userId: string | readonly string[], spaceId?: string, ids?: string[], details = false) {
  const readers = typeof userId === "string" ? [userId] : userId;
  const checks: { sql: string; params: (string | number)[] }[] = [];
  for (const reader of readers) {
    checks.push(await restrictedSourceFilter(app, reader));
    if (readers.length > 1) {
      checks.push(spacePredicate(await spacesWithCapability(app, reader, "sources.view"), "sources.space_id"));
      // As in originalLimits, the owner need not have a separate cached Feishu answer.
      if (await isOwner(app, reader)) continue;
    }
    checks.push(await feishuAllowsSql(app, reader));
  }
  const columns = details ? "sources.id, sources.space_id, sources.title, sources.kind, sources.uri" : "sources.id";
  const sql = `select ${columns} from sources join spaces on spaces.id=sources.space_id
    where ${ids ? "sources.id in (select value from json_each(?)) and " : ""}${checks.map(c => c.sql).join(" and ") || "1=0"}
    ${spaceId ? "and sources.space_id=?" : ""} ${spaceId || details ? "and sources.deleted_at is null" : ""}`;
  return { sql, params: [...(ids ? [JSON.stringify(ids)] : []), ...checks.flatMap(c => c.params), ...(spaceId ? [spaceId] : [])] };
}

export type SourceSummary = Pick<Row, "id" | "space_id" | "kind" | "uri"> & { title: string };

/** A report can take the matching titles in the same indexed lookup as the permission check. */
export async function readableSourceIds(app: App, userId: string | readonly string[], ids: string[], spaceId?: string, details?: Map<string, SourceSummary>) {
  const q = await readableSourceQuery(app, userId, spaceId, ids, !!details);
  const rows = await all<SourceSummary>(app.db, q.sql, ...q.params);
  if (details) for (const row of rows) details.set(row.id, row);
  return new Set(rows.map(r => r.id));
}

async function hiddenSourceFilter(app: App, readers: readonly string[], spaceId: string) {
  if (readers.length !== 1) {
    const q = await readableSourceQuery(app, readers, spaceId);
    return { sql: `deleted_at is null and id not in (${q.sql})`, params: q.params, manages: false };
  }
  const [userId] = readers;
  const own = await privateFilter(app, userId, "sources");
  const manages = await can(app, userId, "space.manage", spaceId);
  const sql = `(not ${own.sql}${manages ? "" : ` or visibility='restricted'
    and not exists(select 1 from source_viewers v where v.user_id=? and v.source_id=sources.id)`})`;
  return { sql, params: [...own.params, ...(manages ? [] : [userId])], manages };
}

/** Hidden IDs for a space's catalog and annotation queue, without checking individual rows. */
export async function hiddenSourceIds(app: App, userId: string | readonly string[], spaceId: string) {
  const filter = await hiddenSourceFilter(app, typeof userId === "string" ? [userId] : userId, spaceId);
  const hidden = await all<{ id: string }>(app.db, `select id from sources where space_id=? and ${filter.sql}`, spaceId, ...filter.params);
  return filter.manages && !hidden.length ? undefined : new Set(hidden.map(s => s.id));
}

/** Not to be sent elsewhere (another server, a share link): restricted, 仅私下, or under the Feishu access check. */
export async function keptHereIds(app: App, ids: string[]) {
  const rows = await all<Row & { larkAccess: unknown }>(app.db, `select s.id, s.space_id, s.visibility, s.kind, s.meta,
    json_extract(p.settings, '$.larkAccess') larkAccess from sources s join spaces p on p.id = s.space_id
    where s.id in (select value from json_each(?))`, JSON.stringify(ids));
  return new Set(rows.filter(r => r.visibility === "restricted" || r.visibility === "private" || ((r.larkAccess || r.visibility === "lark-access") && docToken(r))).map(r => r.id));
}
export async function keptHere(app: App, sourceId: string) {
  return (await keptHereIds(app, [sourceId])).has(sourceId);
}

/**
 * The original's own limits once the space is allowed: restricted (its viewers and its own space's
 * managers) and the Feishu check (its space's setting or its own property). Always judged on the
 * original's row and space, whichever space let the reader in.
 */
async function originalLimits(app: App, userId: string, r: Row): Promise<boolean | "check"> {
  if (await isOwner(app, userId)) return true;
  if (r.visibility === "restricted" && !await can(app, userId, "space.manage", r.space_id) && !await one(app.db, "select 1 from source_viewers where source_id = ? and user_id = ?", r.id, userId)) return false;
  if (await feishuDecides(app, r)) {
    // The whole company may read it by link (auth/lark-readers-sync.ts): anyone here with a Feishu identity.
    if (await docLinkOpen(app, docToken(r)!) && await hasFeishuIdentity(app, userId)) return true;
    const c = await one<{ allowed: number; checked_at: string }>(app.db, "select allowed, checked_at from source_access where source_id = ? and user_id = ?", r.id, userId);
    if (c && Date.now() - Date.parse(c.checked_at) < DAY_MS) return !!c.allowed;
    return "check";
  }
  return true;
}

/** What is known now: true / false, or "check" when Feishu has to be asked (sourceReadable does). */
export async function sourceVisible(app: App, userId: string, sourceId: string): Promise<boolean | "check"> {
  if (await isHiddenPrivate(app, userId, "source", sourceId)) return false;
  if (await hasAllSpaces(app, userId)) return true;
  const r = await rowOf(app, sourceId);
  if (!r || !await can(app, userId, "sources.view", r.space_id)) return false;
  return originalLimits(app, userId, r);
}

/** Those of many sources this person reads now: their space, then `sourceVisible` being true ("check" is not), asked once for all. */
export async function visibleSourceIds(app: App, userId: string, sources: readonly Pick<Row, "id" | "space_id">[]): Promise<Set<string>> {
  if (!sources.length) return new Set();
  const spaces = new Set(await seqFilter(new Set(sources.map(s => s.space_id)), id => can(app, userId, "sources.view", id)));
  const hidden = await hiddenPrivate(app, userId, "source", sources.map(s => s.id));
  const ids = sources.filter(s => spaces.has(s.space_id) && !hidden.has(s.id)).map(s => s.id);
  return !ids.length || await isOwner(app, userId) ? new Set(ids) : readableSourceIds(app, userId, ids);
}

/**
 * Read through a share entry (sources/shared/): `sources.view` is checked on the entry's target space,
 * everything else on the original as for `sourceVisible`. Managing the target space does not make
 * anyone a viewer of a restricted original. A copy read with one person's Feishu (`meta.perReader`)
 * is never read through an entry, not even by someone who sees every space. An original its person has
 * set 仅私下 is: doing so takes back the entries it had (context/shared/range.ts), so a live one was made
 * after they were shown it and agreed. The caller has already checked that the entry is live.
 */
export async function sourceVisibleViaEntry(app: App, userId: string, originalId: string, entrySpaceId: string): Promise<boolean | "check"> {
  const r = await rowOf(app, originalId);
  if (!r || json<{ perReader?: unknown }>(r.meta, {}).perReader) return false;
  if (await hasAllSpaces(app, userId)) return true;
  if (!await can(app, userId, "sources.view", entrySpaceId)) return false;
  return originalLimits(app, userId, r);
}

/**
 * The SQL form of `sourceVisibleViaEntry(...) === true`, to leave records out before a LIMIT: a
 * condition on a `sources` row (joined with its space as `spaces`) read through an entry whose target
 * space is in the column `entrySpace`. "check" counts as not readable; nothing asks Feishu. A
 * per-reader copy stays out even for someone who sees every space.
 */
export async function viaEntryVisibleSql(app: App, userId: string, entrySpace: string): Promise<{ sql: string; params: (string | number)[] }> {
  const notPerReader = "coalesce(json_extract(sources.meta,'$.perReader'),0)=0";
  if (await hasAllSpaces(app, userId)) return { sql: notPerReader, params: [] };
  const readers = await spacesWithCapability(app, userId, "sources.view");
  const space = readers === null ? { sql: "1=1", params: [] }
    : { sql: readers.length ? `${entrySpace} in (${readers.map(() => "?").join(",")})` : "1=0", params: readers };
  const own = `${notPerReader} and ${space.sql}`;
  if (await isOwner(app, userId)) return { sql: own, params: space.params };
  const restricted = await restrictedFlag(app, userId), feishu = await feishuAllowsSql(app, userId);
  return { sql: `${own} and ${restricted.sql} and ${feishu.sql}`, params: [...space.params, ...restricted.params, ...feishu.params] };
}

/** When asking Feishu failed (not an answer: expired connection, missing scope, network), per person and source. */
const failedAt = new Map<string, number>();
const RETRY_MS = 10 * 60_000;

/**
 * Ask Feishu, as the person, whether they may view the document. Its answer is kept a day; a failed
 * call is not an answer: they are kept out for now and Feishu is asked again after a while.
 */
async function askFeishu(app: App, userId: string, r: Row) {
  const key = `${userId}:${r.id}`;
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) return false;
  let allowed: boolean | null = null;
  try {
    // Asked with the person's own connection (visibility/doc-access.ts). The Feishu module off: nobody is
    // asked, the same as no answer. Only a real true / false is an answer.
    const answer = await docAccessOf("lark")?.canView(app, userId, docToken(r)!, await docObjType(app, docToken(r)!, r.uri));
    if (typeof answer === "boolean") allowed = answer;
  } catch {
    allowed = null;
  }
  if (allowed === null) {
    failedAt.set(key, Date.now());
    return false;
  }
  failedAt.delete(key);
  // A turn of its own: a page that only reads (dbRead) would otherwise start over here and ask again.
  await dbTurn(() => run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?) on conflict(source_id,user_id) do update set allowed = excluded.allowed, checked_at = excluded.checked_at", r.id, userId, allowed ? 1 : 0, now()));
  return allowed;
}

/** Ask Feishu, as the person, whether they may view this document (auth/chat-readers.ts: one linked in their group). */
export async function askFeishuAbout(app: App, userId: string, sourceId: string) {
  const r = await rowOf(app, sourceId);
  return !!r && !!docToken(r) && askFeishu(app, userId, r);
}

/**
 * Whether this person may read the source now, asking Feishu when that is what decides. With
 * `entrySpaceId` (a live share entry's target, given by sources/shared/access.ts only), the space
 * checked is that one; Feishu is still asked about the original with the reader's own connection.
 */
export async function sourceReadable(app: App, userId: string | readonly string[], sourceId: string, entrySpaceId?: string): Promise<boolean> {
  const readers = typeof userId === "string" ? [userId] : userId;
  if (!readers.length) return false;
  return seqEvery(readers, async reader => {
    const v = entrySpaceId === undefined ? await sourceVisible(app, reader, sourceId) : await sourceVisibleViaEntry(app, reader, sourceId, entrySpaceId);
    if (v !== "check") return v;
    // A joint read must not ask the platform on another person's behalf.
    return readers.length === 1 && askFeishu(app, reader, (await rowOf(app, sourceId))!);
  });
}

export async function requireReadable(app: App, userId: string | readonly string[], sourceId: string) {
  if (!(await sourceReadable(app, userId, sourceId))) throw new HttpError(403, "这份材料只对部分人开放（受限，或要你在飞书里有阅读权限）");
}

/**
 * For search over share entries: given a hit's source id, the live entry it stands for, from a trusted
 * resolver (sources/shared/). Null for an ordinary original, which keeps the ordinary check.
 */
export type EntryOf = (sourceId: string) => { originalId: string; entrySpaceId: string } | null | Promise<{ originalId: string; entrySpaceId: string } | null>;

/** One hit's source: through its entry when the resolver names one. */
async function hitVisible(app: App, userId: string, sourceId: string, entryOf?: EntryOf) {
  const entry = await entryOf?.(sourceId);
  return entry ? { v: await sourceVisibleViaEntry(app, userId, entry.originalId, entry.entrySpaceId), entry } : { v: await sourceVisible(app, userId, sourceId), entry: null };
}


/** What it takes to see each type of search hit. A type not listed here is given to nobody. */
export const HIT_VIEW: Readonly<Record<string, Capability>> = {
  chunk: "sources.view", symbol: "sources.view", page: "wiki.view", memory: "memories.view", requirement: "requirements.view", item: "items.view", profile: "sources.view",
};

/**
 * Search hits as this person may see them: restricted and 仅私下 ones they may not see dropped; Feishu documents
 * whose access is not known yet keep their title and are checked in the background unless knownOnly is set.
 */
export async function visibleHits<H extends { id?: string; sourceId?: string; snippet: string; type?: string; spaceId?: string }>(app: App, userId: string, found: H[], entryOf?: EntryOf, knownOnly = false): Promise<H[]> {
  const capOf = (h: H) => HIT_VIEW[h.type ?? "chunk"];
  const hits = await withoutPrivate(app, userId, found.filter(capOf), async id => !!await entryOf?.(id));
  if (await hasAllSpaces(app, userId)) return hits;
  const access = await capabilityAccess(app, userId);
  const items = await itemTargets(app, hits.flatMap(h => h.type === "item" && h.id ? [h.id] : []));
  const out: H[] = [];
  for (const h of hits) {
    // Whose it is counts for an item, not its space alone.
    if (h.type === "item" ? !items.has(h.id ?? "") || !await can(app, userId, "items.view", items.get(h.id!), access) : h.spaceId && !access.source(capOf(h), h.spaceId)) continue;
    const { sourceId } = h;
    if (!sourceId) {
      out.push(h);
      continue;
    }
    const { v, entry } = await hitVisible(app, userId, sourceId, entryOf);
    if (v === true) out.push(h);
    else if (v === "check" && !knownOnly) {
      // The title only until Feishu answers: no heading either (it is body text), and `access` keeps a later view
      // (search/present.ts) from reading the text again by the chunk id.
      out.push({ ...h, snippet: "（要先核对你在飞书里对这篇文档的阅读权限，读它时会核对）", access: "check", ...("path" in h ? { path: "" } : {}) });
      void (entry ? dbTurn(() => sourceReadable(app, userId, entry.originalId, entry.entrySpaceId)) : dbTurn(() => sourceReadable(app, userId, sourceId))).catch(() => {});
    }
  }
  return out;
}

/** For search (SearchOptions.visible): whether a source may be shown at all; one to check is shown by title. None for unrestricted access. */
export async function hitFilter(app: App, userId: string, entryOf?: EntryOf, knownOnly = false) {
  if (await hasAllSpaces(app, userId)) {
    const hidden = await hiddenPrivate(app, userId, "source");
    return hidden.size ? async (sourceId: string) => !hidden.has(sourceId) || !!await entryOf?.(sourceId) : undefined;
  }
  return async (sourceId: string) => {
    const { v } = await hitVisible(app, userId, sourceId, entryOf);
    return v === true || (!knownOnly && v === "check");
  };
}

/** Restricted by hand, or kept 仅私下 (not the Feishu access check, which only decides who reads the text). */
export const isRestricted = async (app: App, sourceId: string) => ["restricted", "private"].includes((await rowOf(app, sourceId))?.visibility ?? "");

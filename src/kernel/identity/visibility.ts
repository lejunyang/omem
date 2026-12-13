import { capabilityAccess, spacesWithCapability, type Capability } from "./capabilities.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { findSpace } from "../../core/spaces.ts";
import { readLarkSecrets } from "../../adapters/channels/lark/lark-setup.ts";
import { accessToken } from "./connections/connections.ts";
import { can, hasAllSpaces, isOwner, spacePredicate, spacesWith } from "./permissions.ts";
import { authFetch } from "./connections/providers.ts";

/**
 * Who may see a source beyond its space (docs/v2/kernel/multi-user.md, “材料级可见性”):
 *
 * - `restricted`: only the people recorded in source_viewers, the space's managers and the owner — a
 *   private chat put into a project space, say.
 * - A space with `settings.larkAccess` (“按来源权限过滤”): a Feishu document there is seen in full only
 *   by those Feishu says may view it, asked with their own connection and kept for a day
 *   (`source_access`); without a connection, not at all. Search shows such a hit's title only until
 *   the person's access is known.
 * - `lark-access`: the same check as the document's own property, whatever its space's setting — a
 *   member's document filed into a team space when they asked for that (sources/member-homing.ts),
 *   or one a manager set so.
 *
 * Neither ever leaves this server (core/federation.ts) or goes into a share link (core/shares.ts).
 */
const DAY_MS = 86400_000;

type Row = { id: string; space_id: string; kind: string; visibility: string; meta: string; uri: string };
const rowOf = (app: App, id: string) => one<Row>(app.db, "select id, space_id, kind, visibility, meta, uri from sources where id = ?", id);

/** The open platform's address for this tenant's brand (Feishu or Lark). */
export const feishuBase = (app: App) => (readLarkSecrets(app.home)[app.config.lark.appId ?? ""]?.brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn");

/** What Feishu's permission calls want as `type` for a document: the wiki node's object type, else read off its link. */
export function docObjType(app: App, token: string, uri: string) {
  const known = one<{ t: string | null }>(app.db, "select obj_type t from wiki_nodes where obj_token = ? and obj_type is not null limit 1", token)?.t;
  if (known) return known;
  const path = /\/(docx|docs|doc|sheets|base|bitable|mindnotes|slides|file)\//.exec(uri)?.[1];
  return ({ docs: "doc", sheets: "sheet", base: "bitable", mindnotes: "mindnote" } as Record<string, string>)[path ?? ""] ?? path ?? "docx";
}

/** Someone with a Feishu identity here (bot alias, or seen by lark-cli under their email). */
export function hasFeishuIdentity(app: App, userId: string) {
  return !!one(app.db, `select 1 from identities where user_id = ? and channel = 'lark'
    union select 1 from lark_people p where p.user_id = ? or (p.email is not null and p.email = (select email from users where id = ?))`, userId, userId, userId);
}
const larkAccessSpace = (app: App, spaceId: string) => !!findSpace(app, spaceId)?.settings.larkAccess;
const docToken = (r: Row) => (r.kind === "doc" ? (json<{ documentId?: string }>(r.meta, {}).documentId ?? null) : null);
export type Visibility = "space" | "restricted" | "lark-access";

export function setVisibility(app: App, sourceId: string, visibility: Visibility, viewers: string[] = []) {
  const r = rowOf(app, sourceId);
  if (!r) throw new HttpError(404, "材料不存在");
  if (visibility === "lark-access" && !docToken(r)) throw new HttpError(400, "只有飞书文档能按飞书权限显示");
  run(app.db, "update sources set visibility = ? where id = ?", visibility, sourceId);
  for (const v of viewers) run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,'granted',?) on conflict(source_id,user_id) do nothing", sourceId, v, now());
}
export const viewersOf = (app: App, sourceId: string) => all<{ user_id: string }>(app.db, "select user_id from source_viewers where source_id = ?", sourceId).map((r) => r.user_id);

/** SQL for the restricted flag on a list of sources already scoped by space.
 * Work files and chats have no additional external document permission to check. */
export function restrictedSourceFilter(app: App, userId: string) {
  const manages = spacesWith(app, userId, "space.manage");
  if (!manages) return { sql: "1", params: [] };
  // The owner's unqualified catalog also uses this filter for totals and pagination.
  if (isOwner(app, userId)) return spacePredicate(manages, "sources.space_id");
  return {
    sql: "(sources.visibility != 'restricted' or sources.space_id in (select value from json_each(?)) or exists (select 1 from source_viewers v where v.source_id=sources.id and v.user_id=?))",
    params: [JSON.stringify(manages), userId],
  };
}

/** The Feishu check answered “may view” (not “no”, not unknown), on `sources` joined with its space as `spaces`. */
function feishuAllowsSql(app: App, userId: string) {
  return { sql: `((coalesce(json_extract(spaces.settings,'$.larkAccess'),0)=0 and sources.visibility!='lark-access') or sources.kind!='doc'
      or coalesce(json_extract(sources.meta,'$.documentId'),'')=''
      or (?=1 and exists(select 1 from lark_doc_public p where p.token=json_extract(sources.meta,'$.documentId') and p.open=1))
      or exists(select 1 from source_access a where a.source_id=sources.id and a.user_id=? and a.allowed=1 and a.checked_at>?))`,
  params: [Number(hasFeishuIdentity(app, userId)), userId, new Date(Date.now() - DAY_MS).toISOString()] };
}

/** Only sources with known access. The caller must also check the space capability.
 * Selecting from this query before LIMIT keeps inaccessible sources out of counts and entire batches. */
export function readableSourceQuery(app: App, userId: string, spaceId?: string, ids?: string[]) {
  const restricted = restrictedSourceFilter(app, userId);
  const feishu = feishuAllowsSql(app, userId);
  const sql = `select sources.id from sources join spaces on spaces.id=sources.space_id
    where ${ids ? "sources.id in (select value from json_each(?)) and " : ""}${restricted.sql}
    ${spaceId ? "and sources.space_id=? and sources.deleted_at is null" : ""}
    and ${feishu.sql}`;
  return { sql, params: [...(ids ? [JSON.stringify(ids)] : []), ...restricted.params, ...(spaceId ? [spaceId] : []), ...feishu.params] };
}

/** Source text a plugin may receive. */
export function readableSourceIds(app: App, userId: string, ids: string[], spaceId?: string) {
  const q = readableSourceQuery(app, userId, spaceId, ids);
  return new Set(all<{ id: string }>(app.db, q.sql, ...q.params).map(r => r.id));
}

/** Hidden IDs for a space's catalog and annotation queue, without checking individual rows. */
export function hiddenSourceIds(app: App, userId: string, spaceId: string) {
  if (can(app, userId, "space.manage", spaceId)) return undefined;
  return new Set(all<{ id: string }>(app.db, `select id from sources where space_id=? and visibility='restricted'
    and not exists(select 1 from source_viewers v where v.user_id=? and v.source_id=sources.id)`, spaceId, userId).map(s => s.id));
}

/** Not to be sent elsewhere (another server, a share link): restricted, or under the Feishu access check. */
export function keptHereIds(app: App, ids: string[]) {
  const rows = all<Row & { larkAccess: unknown }>(app.db, `select s.id, s.space_id, s.visibility, s.kind, s.meta,
    json_extract(p.settings, '$.larkAccess') larkAccess from sources s join spaces p on p.id = s.space_id
    where s.id in (select value from json_each(?))`, JSON.stringify(ids));
  return new Set(rows.filter(r => r.visibility === "restricted" || ((r.larkAccess || r.visibility === "lark-access") && docToken(r))).map(r => r.id));
}
export function keptHere(app: App, sourceId: string) {
  return keptHereIds(app, [sourceId]).has(sourceId);
}

/** What the original's limits look up about one reader: asked row by row, or loaded once for a batch. */
type Facts = {
  manages(spaceId: string): boolean;
  viewer(sourceId: string): boolean;
  larkSpace(spaceId: string): boolean;
  open(token: string): boolean;
  feishuIdentity(): boolean;
  access(sourceId: string): { allowed: number; checked_at: string } | undefined;
};
const rowFacts = (app: App, userId: string): Facts => ({
  manages: spaceId => can(app, userId, "space.manage", spaceId),
  viewer: sourceId => !!one(app.db, "select 1 from source_viewers where source_id = ? and user_id = ?", sourceId, userId),
  larkSpace: spaceId => larkAccessSpace(app, spaceId),
  open: token => !!one(app.db, "select 1 from lark_doc_public where token = ? and open = 1", token),
  feishuIdentity: () => hasFeishuIdentity(app, userId),
  access: sourceId => one<{ allowed: number; checked_at: string }>(app.db, "select allowed, checked_at from source_access where source_id = ? and user_id = ?", sourceId, userId),
});

/**
 * The original's own limits once the space is allowed: restricted (its viewers and its own space's
 * managers) and the Feishu check (its space's setting or its own property). Always judged on the
 * original's row and space, whichever space let the reader in.
 */
function originalLimits(app: App, userId: string, r: Row, facts: Facts = rowFacts(app, userId)): boolean | "check" {
  if (isOwner(app, userId)) return true;
  if (r.visibility === "restricted" && !facts.manages(r.space_id) && !facts.viewer(r.id)) return false;
  const token = docToken(r);
  // Read in full only by those Feishu lets view it: the space's setting, or the document's own.
  if (token && (r.visibility === "lark-access" || facts.larkSpace(r.space_id))) {
    // The whole company may read it by link (auth/lark-readers-sync.ts): anyone here with a Feishu identity.
    if (facts.open(token) && facts.feishuIdentity()) return true;
    const c = facts.access(r.id);
    if (c && Date.now() - Date.parse(c.checked_at) < DAY_MS) return !!c.allowed;
    return "check";
  }
  return true;
}

/** What is known now: true / false, or "check" when Feishu has to be asked (sourceReadable does). */
export function sourceVisible(app: App, userId: string, sourceId: string): boolean | "check" {
  if (hasAllSpaces(app, userId)) return true;
  const r = rowOf(app, sourceId);
  if (!r || !can(app, userId, "sources.view", r.space_id)) return false;
  return originalLimits(app, userId, r);
}

/**
 * Read through a share entry (sources/shared/): `sources.view` is checked on the entry's target space,
 * everything else on the original as for `sourceVisible`. Managing the target space does not make
 * anyone a viewer of a restricted original. A copy read with one person's Feishu (`meta.perReader`)
 * is never read through an entry. The caller has already checked that the entry is live.
 */
export function sourceVisibleViaEntry(app: App, userId: string, originalId: string, entrySpaceId: string): boolean | "check" {
  if (hasAllSpaces(app, userId)) return true;
  const r = rowOf(app, originalId);
  if (!r || json<{ perReader?: unknown }>(r.meta, {}).perReader || !can(app, userId, "sources.view", entrySpaceId)) return false;
  return originalLimits(app, userId, r);
}

export type EntryRef = { originalId: string; entrySpaceId: string };

/**
 * `sourceVisibleViaEntry` for a batch of reads, same rule: the originals with their spaces' settings,
 * the reader's viewer rows, Feishu answers, open links, managed spaces and capabilities are each read
 * once for the batch, not per original. For lists showing a page of records about shared materials;
 * nothing asks Feishu.
 */
export function sourcesVisibleViaEntries(app: App, userId: string, refs: EntryRef[]): (boolean | "check")[] {
  if (hasAllSpaces(app, userId)) return refs.map(() => true);
  if (!refs.length) return [];
  const ids = [...new Set(refs.map(r => r.originalId))];
  const marks = (list: string[]) => list.map(() => "?").join(",");
  const rows = new Map(all<Row & { lark: unknown }>(app.db, `select s.id, s.space_id, s.kind, s.visibility, s.meta, s.uri,
    json_extract(p.settings, '$.larkAccess') lark from sources s join spaces p on p.id = s.space_id
    where s.id in (${marks(ids)})`, ...ids).map(r => [r.id, r]));
  const larkSpaces = new Set([...rows.values()].filter(r => r.lark).map(r => r.space_id));
  const listed = (sql: string, ...params: string[]) => new Set(all<{ v: string }>(app.db, sql, ...params).map(r => r.v));
  const viewers = listed(`select source_id v from source_viewers where user_id = ? and source_id in (${marks(ids)})`, userId, ...ids);
  const tokens = [...rows.values()].map(docToken).filter((t): t is string => !!t);
  const open = tokens.length ? listed(`select token v from lark_doc_public where open = 1 and token in (${marks(tokens)})`, ...tokens) : new Set<string>();
  const access = new Map(all<{ source_id: string; allowed: number; checked_at: string }>(app.db,
    `select source_id, allowed, checked_at from source_access where user_id = ? and source_id in (${marks(ids)})`, userId, ...ids).map(r => [r.source_id, r]));
  const manages = spacesWith(app, userId, "space.manage");
  let identity: boolean | undefined;
  const facts: Facts = {
    manages: spaceId => manages === null || manages.includes(spaceId),
    viewer: sourceId => viewers.has(sourceId),
    larkSpace: spaceId => larkSpaces.has(spaceId),
    open: token => open.has(token),
    feishuIdentity: () => (identity ??= hasFeishuIdentity(app, userId)),
    access: sourceId => access.get(sourceId),
  };
  const capabilities = capabilityAccess(app, userId);
  return refs.map(({ originalId, entrySpaceId }) => {
    const r = rows.get(originalId);
    if (!r || json<{ perReader?: unknown }>(r.meta, {}).perReader || !capabilities.source("sources.view", entrySpaceId)) return false;
    return originalLimits(app, userId, r, facts);
  });
}

/**
 * The SQL form of `sourceVisibleViaEntry(...) === true`, to leave records out before a LIMIT: a
 * condition on a `sources` row (joined with its space as `spaces`) read through an entry whose target
 * space is in the column `entrySpace`. "check" counts as not readable; nothing asks Feishu.
 */
export function viaEntryVisibleSql(app: App, userId: string, entrySpace: string): { sql: string; params: (string | number)[] } {
  if (hasAllSpaces(app, userId)) return { sql: "1=1", params: [] };
  const readers = spacesWithCapability(app, userId, "sources.view");
  const space = readers === null ? { sql: "1=1", params: [] }
    : { sql: readers.length ? `${entrySpace} in (${readers.map(() => "?").join(",")})` : "1=0", params: readers };
  const own = `coalesce(json_extract(sources.meta,'$.perReader'),0)=0 and ${space.sql}`;
  if (isOwner(app, userId)) return { sql: own, params: space.params };
  const restricted = restrictedSourceFilter(app, userId), feishu = feishuAllowsSql(app, userId);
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
    const token = await accessToken(app, userId, "lark");
    if (token) {
      const res = await authFetch(`${feishuBase(app)}/open-apis/drive/v1/permissions/${encodeURIComponent(docToken(r)!)}/members/auth?type=${docObjType(app, docToken(r)!, r.uri)}&action=view`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      const v = (await res.json()) as { code?: number; data?: { auth_result?: boolean } };
      if (v.code === 0) allowed = !!v.data?.auth_result;
    }
  } catch {
    allowed = null;
  }
  if (allowed === null) {
    failedAt.set(key, Date.now());
    return false;
  }
  failedAt.delete(key);
  run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?) on conflict(source_id,user_id) do update set allowed = excluded.allowed, checked_at = excluded.checked_at", r.id, userId, allowed ? 1 : 0, now());
  return allowed;
}

/** Ask Feishu, as the person, whether they may view this document (auth/chat-readers.ts: one linked in their group). */
export async function askFeishuAbout(app: App, userId: string, sourceId: string) {
  const r = rowOf(app, sourceId);
  return !!r && !!docToken(r) && askFeishu(app, userId, r);
}

/**
 * Whether this person may read the source now, asking Feishu when that is what decides. With
 * `entrySpaceId` (a live share entry's target, given by sources/shared/access.ts only), the space
 * checked is that one; Feishu is still asked about the original with the reader's own connection.
 */
export async function sourceReadable(app: App, userId: string, sourceId: string, entrySpaceId?: string): Promise<boolean> {
  const v = entrySpaceId === undefined ? sourceVisible(app, userId, sourceId) : sourceVisibleViaEntry(app, userId, sourceId, entrySpaceId);
  if (v !== "check") return v;
  return askFeishu(app, userId, rowOf(app, sourceId)!);
}

export async function requireReadable(app: App, userId: string, sourceId: string) {
  if (!(await sourceReadable(app, userId, sourceId))) throw new HttpError(403, "这份材料只对部分人开放（受限，或要你在飞书里有阅读权限）");
}

/**
 * For search over share entries: given a hit's source id, the live entry it stands for, from a trusted
 * resolver (sources/shared/). Null for an ordinary original, which keeps the ordinary check.
 */
export type EntryOf = (sourceId: string) => { originalId: string; entrySpaceId: string } | null;

/** One hit's source: through its entry when the resolver names one. */
function hitVisible(app: App, userId: string, sourceId: string, entryOf?: EntryOf) {
  const entry = entryOf?.(sourceId);
  return entry ? { v: sourceVisibleViaEntry(app, userId, entry.originalId, entry.entrySpaceId), entry } : { v: sourceVisible(app, userId, sourceId), entry: null };
}

/**
 * Search hits as this person may see them: restricted ones they may not see dropped; Feishu documents
 * whose access is not known yet keep their title, without the text (and are checked in the background).
 */
export function visibleHits<H extends { sourceId?: string; snippet: string; type?: string; spaceId?: string }>(app: App, userId: string, hits: H[], entryOf?: EntryOf): H[] {
  if (hasAllSpaces(app, userId)) return hits;
  const access = capabilityAccess(app, userId);
  const types: Record<string, Capability> = { page: "wiki.view", memory: "memories.view", requirement: "requirements.view" };
  const out: H[] = [];
  for (const h of hits) {
    if (h.spaceId && !access.source(types[h.type ?? ""] ?? "sources.view", h.spaceId)) continue;
    if (!h.sourceId) {
      out.push(h);
      continue;
    }
    const { v, entry } = hitVisible(app, userId, h.sourceId, entryOf);
    if (v === true) out.push(h);
    else if (v === "check") {
      out.push({ ...h, snippet: "（要先核对你在飞书里对这篇文档的阅读权限，读它时会核对）" });
      void (entry ? sourceReadable(app, userId, entry.originalId, entry.entrySpaceId) : sourceReadable(app, userId, h.sourceId)).catch(() => {});
    }
  }
  return out;
}

/** For search (SearchOptions.visible): whether a source may be shown at all; one to check is shown by title. None for unrestricted access. */
export function hitFilter(app: App, userId: string, entryOf?: EntryOf) {
  if (hasAllSpaces(app, userId)) return undefined;
  return (sourceId: string) => hitVisible(app, userId, sourceId, entryOf).v !== false;
}

/** Restricted by hand (not the Feishu access check, which only decides who reads the text). */
export const isRestricted = (app: App, sourceId: string) => rowOf(app, sourceId)?.visibility === "restricted";

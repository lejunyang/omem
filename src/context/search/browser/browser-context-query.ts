import { sqliteFunction, all, type Db } from "../../../core/db.ts";
import type { SQLInputValue } from "node:sqlite";
import { browserHostRanges, browserHostname, normalizeBrowserUrl } from "./browser-url.ts";
import { classExclusion, type ClassRule } from "../../../kernel/modules/context-classes.ts";
import { privateRows } from "../../../kernel/identity/visibility/private.ts";

import type { BrowserWatch, WatchState } from "../../../adapters/remote/watch/watches.ts";

export type BrowserWatchContext = { type: "watch"; id: string; title: string; label: string; url: string; locator: BrowserWatch["locator"]; condition: string; intervalMinutes: number; spaceId: string; ruleId: string; state: WatchState; paused: boolean; lastChangedAt: string | null };
export type BrowserSource = { type: "source"; id: string; ref: string; title: string; kind: string; spaceId: string; updatedAt: string };
export type BrowserPage = { type: "page"; id: string; slug: string; title: string; spaceId: string };
export type BrowserSkill = { type: "skill"; name: string; description: string };
export type BrowserRelated = { type: "page" | "memory"; id: string; title: string; spaceId: string; slug?: string; ref?: string; snippet: string };
/** New categories (such as watches) can be appended without changing existing groups. */
export type BrowserContextGroup =
  | { id: "url-sources" | "site-sources"; total: number; items: BrowserSource[] }
  | { id: "wiki"; total: number; items: BrowserPage[] }
  | { id: "related"; total: number; items: BrowserRelated[] }
  | { id: "skills"; total: number; items: BrowserSkill[] }
  | { id: "watches"; total: number; items: BrowserWatchContext[] };
export type BrowserContextResult = { groups: BrowserContextGroup[] };
export type BrowserContextScope = {
  sources: string[] | null; pages: string[] | null; manages: string[] | null; userId: string;
  /** Whose 仅私下 sources and pages are shown (kernel/identity/visibility/private.ts `privateReader`). */
  privateOf: string;
  /** Kinds that are off (search/context-off.ts): subclasses of sources and pages left out, pages not read at all. Absent while all are on. */
  off?: { sources: readonly ClassRule[]; pages: readonly ClassRule[]; pagesOff: boolean };
};

/** How an address matches the page: 1 the same URL, 0 the same host on another path or query, -1 another host or not a web address. */
export function browserMatch(value: unknown, host: string, path: string, key: string): number {
  if (typeof value !== "string") return -1;
  let url: URL;
  try { url = new URL(value); } catch { return -1; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname !== host) return -1;
  // Most host candidates have a different path: tracking parameters and fragments need no work.
  if ((url.pathname.replace(/\/+$/, "") || "/") !== path) return 0;
  return normalizeBrowserUrl(value) === key ? 1 : 0;
}

/**
 * The same two functions inside SQLite, for the SQL capture and diff scripts that replay older statements.
 * The application matches in the reader instead (browserMatch, browserHostname): PostgreSQL has no
 * application-registered SQL functions, and both backends must give the same results.
 */
export function registerBrowserUrlFunctions(db: Db) {
  sqliteFunction(db, "browser_host", { deterministic: true }, value => typeof value === "string" ? browserHostname(value) : null);
  sqliteFunction(db, "browser_match", { deterministic: true }, (value, host, path, key) => browserMatch(value, String(host), String(path), String(key)));
}

/** Candidate sources for a page (indexed URI ranges, then the visibility filter); the URL match runs in the reader. */
export function browserSourceQuery(url: string, scope: BrowserContextScope) {
  const key = normalizeBrowserUrl(url)!;
  const host = browserHostname(key)!;
  const params: SQLInputValue[] = [key, url];
  const closed = scope.off && classExclusion(scope.off.sources, { kind: "s.kind", uri: "s.uri" });
  const fields = `id, title, kind, space_id, updated_at, visibility${closed ? ", uri" : ""}`;
  const candidates = [`select ${fields}, uri address from sources indexed by sources_uri where uri in (?, ?) and deleted_at is null`];
  for (const column of ["uri", "json_extract(meta, '$.pageUrl')"]) {
    for (const [lower, upper] of browserHostRanges(host)) {
      candidates.push(`select ${fields}, ${column} address from sources indexed by ${column === "uri" ? "sources_uri_browser" : "sources_page_url"}
        where ${column} collate nocase >= ? and ${column} collate nocase < ? and deleted_at is null`);
      params.push(lower, upper);
    }
  }
  // manages=null is the owner's scope. For members, probe the access cache by its composite key;
  // only a fresh denial needs the document metadata and the space's external-access setting.
  const larkVisible = scope.manages === null ? "1" : `not exists (
    select 1 from source_access a join sources d on d.id=a.source_id join spaces p on p.id=d.space_id
    where a.source_id=s.id and a.user_id=? and a.allowed=0 and julianday(a.checked_at)>julianday(?)
      and s.kind='doc' and coalesce(json_extract(d.meta,'$.documentId'),'')!=''
      and (s.visibility='lark-access' or coalesce(json_extract(p.settings,'$.larkAccess'),0)!=0)
  )`;
  params.push(scope.sources === null ? null : "scoped", JSON.stringify(scope.sources),
    scope.manages === null ? null : "scoped", JSON.stringify(scope.manages), scope.userId, scope.privateOf);
  if (scope.manages !== null) params.push(scope.userId, new Date(Date.now() - 86400_000).toISOString());
  const sql = `with candidates as materialized (${candidates.join(" union all ")})
    select s.id, s.title, s.kind, s.space_id, s.updated_at, s.address from candidates s
    where (? is null or s.space_id in (select value from json_each(?)))
      and (s.visibility!='restricted' or ? is null or s.space_id in (select value from json_each(?))
        or exists(select 1 from source_viewers v where v.source_id=s.id and v.user_id=?))
      and ${privateRows("s")} and ${larkVisible}${closed ? ` and ${closed.sql}` : ""}`;
  if (closed) params.push(...closed.params);
  return { sql, params, host, path: new URL(key).pathname, key };
}

/** Wiki pages citing the matched sources: the five newest and how many there are. */
export function browserCitedQuery(ids: string[], scope: BrowserContextScope) {
  const closed = scope.off && classExclusion(scope.off.pages, { kind: "p.kind", slug: "p.slug" });
  return { sql: `select p.id, p.slug, p.title, p.space_id, count(*) over () total from pages p
    where p.id in (select c.page_id from page_cites c where c.source_id in (select value from json_each(?)))
      and (? is null or p.space_id in (select value from json_each(?))) and ${privateRows("p")}${closed ? ` and ${closed.sql}` : ""}
    order by p.updated_at desc, p.id limit 5`, params: [JSON.stringify(ids), scope.pages === null ? null : "scoped", JSON.stringify(scope.pages), scope.privateOf, ...(closed?.params ?? [])] as SQLInputValue[] };
}

type Candidate = { id: string; title: string; kind: string; space_id: string; updated_at: string; address: string | null };
const newestFirst = (a: { updated_at: string; id: string }, b: { updated_at: string; id: string }) =>
  a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
export async function queryBrowserSources(db: Db, url: string, scope: BrowserContextScope): Promise<BrowserContextResult> {
  const query = browserSourceQuery(url, scope);
  // A source reached through several ranges keeps its best match.
  const best = new Map<string, Candidate & { exact: number }>();
  for (const row of await all<Candidate>(db, query.sql, ...query.params)) {
    const exact = browserMatch(row.address, query.host, query.path, query.key), seen = best.get(row.id);
    if (!seen || exact > seen.exact) best.set(row.id, { ...row, exact });
  }
  const matched = [...best.values()].filter(r => r.exact >= 0).sort(newestFirst);
  const groups: BrowserContextGroup[] = [];
  for (const [id, exact] of [["url-sources", 1], ["site-sources", 0]] as const) {
    const own = matched.filter(r => r.exact === exact);
    if (own.length) groups.push({ id, total: own.length, items: own.slice(0, 5).map(r =>
      ({ type: "source", id: r.id, ref: `src:${r.id}`, title: r.title, kind: r.kind, spaceId: r.space_id, updatedAt: r.updated_at })) });
  }
  if (matched.length && !scope.off?.pagesOff) {
    const cited = browserCitedQuery(matched.map(r => r.id), scope);
    const pages = await all<{ id: string; slug: string; title: string; space_id: string; total: number }>(db, cited.sql, ...cited.params);
    if (pages.length) groups.push({ id: "wiki", total: pages[0].total, items: pages.map(p => ({ type: "page", id: p.id, slug: p.slug, title: p.title, spaceId: p.space_id })) });
  }
  return { groups };
}

/** Recorded skills whose target is on the page's host, newest first; the hostname check runs in the reader. */
export function browserSkillQuery(url: string, userId: string) {
  const host = browserHostname(url)!;
  const params: SQLInputValue[] = [];
  const ranges = browserHostRanges(host).map(([lower, upper]) => {
    params.push(lower, upper);
    return `select target, skill, created_at, user_id from remote_recordings indexed by remote_recordings_target
      where target collate nocase >= ? and target collate nocase < ? and skill is not null and skill != ''`;
  });
  params.push(userId, userId);
  return { sql: `with candidates as (${ranges.join(" union all ")}) select target, skill, created_at from candidates
    where (?='owner' or user_id=?)`, params, host };
}
export async function queryBrowserSkills(db: Db, url: string, userId: string): Promise<{ name: string; at: string }[]> {
  const query = browserSkillQuery(url, userId);
  const latest = new Map<string, string>();
  for (const row of await all<{ target: string; skill: string; created_at: string }>(db, query.sql, ...query.params)) {
    if (browserHostname(row.target) !== query.host) continue;
    if (!latest.has(row.skill) || row.created_at > latest.get(row.skill)!) latest.set(row.skill, row.created_at);
  }
  return [...latest].map(([name, at]) => ({ name, at })).sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

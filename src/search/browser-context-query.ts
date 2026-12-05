import { sqliteFunction, all, type Db } from "../core/db.ts";
import type { SQLInputValue } from "node:sqlite";
import { browserHostRanges, browserHostname, normalizeBrowserUrl } from "./browser-url.ts";

import type { BrowserWatch, WatchState } from "../browser/watches.ts";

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
export type BrowserContextScope = { sources: string[] | null; pages: string[] | null; manages: string[] | null; userId: string };

/** Built-in SQL functions only in indexes; normalization runs on indexed host candidates in the reader. */
export function registerBrowserUrlFunctions(db: Db) {
  sqliteFunction(db, "browser_host", { deterministic: true }, value => typeof value === "string" ? browserHostname(value) : null);
  sqliteFunction(db, "browser_match", { deterministic: true }, (value, host, path, key) => {
    if (typeof value !== "string") return -1;
    let url: URL;
    try { url = new URL(value); } catch { return -1; }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname !== host) return -1;
    // Most host candidates have a different path: tracking parameters and fragments need no work.
    if ((url.pathname.replace(/\/+$/, "") || "/") !== path) return 0;
    return normalizeBrowserUrl(value) === key ? 1 : 0;
  });
}

export function browserSourceQuery(url: string, scope: BrowserContextScope) {
  const key = normalizeBrowserUrl(url)!;
  const host = browserHostname(key)!;
  const params: SQLInputValue[] = [key, url];
  const fields = "id, title, kind, space_id, updated_at, visibility";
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
  params.push(host, new URL(key).pathname, key, scope.sources === null ? null : "scoped", JSON.stringify(scope.sources),
    scope.manages === null ? null : "scoped", JSON.stringify(scope.manages), scope.userId);
  if (scope.manages !== null) params.push(scope.userId, new Date(Date.now() - 86400_000).toISOString());
  params.push(
    scope.pages === null ? null : "scoped", JSON.stringify(scope.pages));
  const sql = `with candidates as materialized (${candidates.join(" union all ")}),
    classified as materialized (
      select s.id, s.title, s.kind, s.space_id, s.updated_at, max(browser_match(s.address,?,?,?)) exact
      from candidates s
      where (? is null or s.space_id in (select value from json_each(?)))
        and (s.visibility!='restricted' or ? is null or s.space_id in (select value from json_each(?))
          or exists(select 1 from source_viewers v where v.source_id=s.id and v.user_id=?))
        and ${larkVisible}
      group by s.id
    ), matched as materialized (
      select * from classified where exact>=0
    ), ranked as (
      select *, count(*) over (partition by exact) total,
        row_number() over (partition by exact order by updated_at desc, id) position from matched
    ), cited as materialized (
      select distinct p.id, p.slug, p.title, p.space_id, p.updated_at
      from matched m join page_cites c on c.source_id=m.id join pages p on p.id=c.page_id
      where (? is null or p.space_id in (select value from json_each(?)))
    ), wiki as (
      select *, count(*) over () total, row_number() over (order by updated_at desc, id) position from cited
    )
    select case when exact then 'url-sources' else 'site-sources' end group_id, total,
      json_object('type','source','id',id,'ref','src:'||id,'title',title,'kind',kind,'spaceId',space_id,'updatedAt',updated_at) item
      from ranked where position<=5
    union all select 'wiki', total, json_object('type','page','id',id,'slug',slug,'title',title,'spaceId',space_id)
      from wiki where position<=5`;
  return { sql, params };
}

export function queryBrowserSources(db: Db, url: string, scope: BrowserContextScope): BrowserContextResult {
  const query = browserSourceQuery(url, scope);
  const rows = all(db, query.sql, ...query.params) as { group_id: "url-sources" | "site-sources" | "wiki"; total: number; item: string }[];
  const groups: BrowserContextGroup[] = [];
  for (const id of ["url-sources", "site-sources", "wiki"] as const) {
    const own = rows.filter(r => r.group_id === id);
    if (own.length) groups.push({ id, total: own[0].total, items: own.map(r => JSON.parse(r.item)) });
  }
  return { groups };
}

export function browserSkillQuery(url: string, userId: string) {
  const host = browserHostname(url)!;
  const params: SQLInputValue[] = [];
  const ranges = browserHostRanges(host).map(([lower, upper]) => {
    params.push(lower, upper);
    return `select target, skill, created_at, user_id from remote_recordings indexed by remote_recordings_target
      where target collate nocase >= ? and target collate nocase < ? and skill is not null and skill != ''`;
  });
  params.push(host, userId, userId);
  return { sql: `with candidates as (${ranges.join(" union all ")}) select skill name, max(created_at) at from candidates
    where browser_host(target)=?
      and (?='owner' or user_id=?) group by skill order by at desc, skill`, params };
}

import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { HttpError, json } from "../../core/util.ts";
import { citeCounts } from "../sources/links/cites.ts";

/**
 * Data definitions (口径条目): one work file per data object — an event, a table, a data set, a
 * dashboard, a metric, an interface — at `数据/口径/<系统>/<对象>.md` in the space the data is looked up
 * for. A file is an original like any other: searched, cited with `src:`, versioned in the data
 * directory's Git. The data-source catalog (`数据/数据源目录.md`) stays an overview of the systems and
 * points at these. The host knows only the generic shape (built-in skill data-sources): which system,
 * what the object is, fields and values, filters, when it was last confirmed. Names of platforms,
 * tables or events are the owner's data and never in code.
 *
 * One object, one file: a write of a new entry whose object (or alias) is already an entry elsewhere in
 * the space is refused with that entry's path, so the same table is not filed twice under another case
 * or with and without its database. An entry is changed by rewriting it, never by appending.
 */

export const DEF_DIR = "数据/口径";
export const CATALOG_PATH = "数据/数据源目录.md";
/** Per-lookup details and timed collection logs: kept and citable, not searched (sources/work.ts). */
export const PROCESS_DIRS = ["数据/查数/", "数据/采集/"];

const clean = (path: string) => path.replace(/\\/g, "/").replace(/^work\//, "").replace(/^\/+/, "");
export const isDefinitionPath = (path: string) => clean(path).startsWith(`${DEF_DIR}/`) && clean(path).length > DEF_DIR.length + 1;
export const isCatalogPath = (path: string) => clean(path) === CATALOG_PATH || clean(path) === CATALOG_PATH.replace(/\.md$/, "");

/**
 * The name an object is known by, for telling two names of one object apart: case, quotes and spaces
 * do not count, nor the database or schema in front of a table (`db.orders` and `ORDERS` are one).
 */
export function definitionKey(name: string) {
  const s = name.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》]/g, "").replace(/\s+/g, "").replace(/\.md$/, "");
  const last = s.slice(s.lastIndexOf(".") + 1);
  return /^\d/.test(last) ? s : last;
}

export type DefinitionHead = { system: string; object: string; kind: string; aliases: string[]; lastConfirmed: string | null; /** What its 待确认 section lists: sources disagree, and later evidence is to settle it. */ unsettled: string[] };

/** The points of the 待确认 section, one per top-level list line (or paragraph). */
function unsettledPoints(text: string) {
  const at = /^#{2,4}[ \t]*待确认[ \t]*$/m.exec(text);
  if (!at) return [];
  return text.slice(at.index + at[0].length).split(/^#{1,4}[ \t]/m)[0].split("\n")
    .filter((l) => /^\S/.test(l)).map((l) => l.replace(/^[-*][ \t]+/, "").trim()).filter(Boolean);
}

/** What an entry says about itself: its title, the 系统 / 种类 / 别名 / 最近确认 lines, else the path. */
export function parseDefinition(path: string, text: string): DefinitionHead {
  const p = clean(path).slice(DEF_DIR.length + 1).replace(/\.md$/i, "").split("/");
  // A blank field ends at the newline. In particular, the following date is never an alias.
  const line = (label: string) => new RegExp(`^[ \\t]*[-*]?[ \\t]*\\**${label}\\**[ \\t]*[:：][ \\t]*\\**[ \\t]*(.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
  const title = /^#[ \t]+(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  const confirmed = /最近确认\**[ \t]*[:：][ \t]*\**[ \t]*(\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ?? null;
  return {
    system: line("系统") || (p.length > 1 ? p[0] : ""),
    object: title || p[p.length - 1],
    kind: line("种类"),
    aliases: line("别名").split(/[、,，;；]/).map((a) => a.trim()).filter(Boolean),
    lastConfirmed: confirmed,
    unsettled: unsettledPoints(text),
  };
}

type EntryRow = { id: string; space_id: string; uri: string; title: string; text: string; updated_at: string };
export type Definition = DefinitionHead & { id: string; spaceId: string; path: string; updatedAt: string; keys: string[] };

const entries = async (app: App, spaces: string[] | null, limit?: number) =>
  (await all<EntryRow>(app.db, `select id, space_id, uri, title, text, updated_at from sources where kind = 'work' and deleted_at is null and visibility <> 'private' and uri like 'work/${DEF_DIR}/%'
    ${spaces ? "and space_id in (select value from json_each(?))" : ""} order by uri${limit ? " limit ?" : ""}`, ...(spaces ? [JSON.stringify(spaces)] : []), ...(limit ? [limit] : [])))
    .map((r): Definition => {
      const path = r.uri.slice(5);
      const head = parseDefinition(path, r.text);
      const file = path.split("/").pop()!.replace(/\.md$/i, "");
      return { ...head, id: r.id, spaceId: r.space_id, path, updatedAt: r.updated_at, keys: [...new Set([head.object, file, ...head.aliases].map(definitionKey).filter(Boolean))] };
    });

/** The entries of some spaces (null: all), with how often each was cited by an answer or a page. */
export async function listDefinitions(app: App, spaces: string[] | null) {
  const list = await entries(app, spaces);
  const uses = await citeCounts(app, list.map((d) => d.id));
  return list.map((d) => ({ ...d, uses: uses.get(d.id) ?? 0 }));
}

/** The entries with something in their 待确认 section, latest first. */
export async function unsettledDefinitions(app: App, spaces: string[] | null) {
  return (await all<EntryRow>(app.db, `select id, space_id, uri, title, text, updated_at from sources where kind = 'work' and deleted_at is null and visibility <> 'private' and uri like 'work/${DEF_DIR}/%'
    and text like '%# 待确认%' ${spaces ? "and space_id in (select value from json_each(?))" : ""} order by updated_at desc`, ...(spaces ? [JSON.stringify(spaces)] : [])))
    .filter((r) => unsettledPoints(r.text).length);
}

/** The entry for an object by any of its names, in these spaces: the same object is one entry. */
export async function findDefinition(app: App, spaces: string[] | null, name: string): Promise<Definition | null> {
  const key = definitionKey(name);
  if (!key) return null;
  return (await entries(app, spaces)).find((d) => d.keys.includes(key)) ?? null;
}

/** The entries a text names an object of, longest name first: what a reading checks new definitions against. */
export async function definitionsNamed(app: App, spaceId: string, text: string, limit = 20): Promise<Definition[]> {
  const said = text.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》\s]/g, "");
  const longest = (d: Definition) => Math.max(0, ...d.keys.filter(k => k.length > 1 && said.includes(k)).map(k => k.length));
  return (await entries(app, [spaceId])).map(d => ({ d, n: longest(d) })).filter(x => x.n).sort((a, b) => b.n - a.n).slice(0, limit).map(x => x.d);
}

/** Match all names in one bounded read of the target's definitions, without citation-count queries. */
export async function matchingDefinitions(app: App, spaceId: string, names: string[]): Promise<Definition[]> {
  const keys = new Set(names.map(definitionKey).filter(Boolean));
  const list = await entries(app, [spaceId], 1001);
  if (list.length > 1000) throw new HttpError(409, "目标空间口径超过 1000 份，请先整理口径后再晋升");
  return list.filter(d => d.keys.some(key => keys.has(key)));
}

/**
 * Before a work file is written: entries and the catalog are changed by rewriting, not by adding a dated
 * section at the end; a new entry for an object that already has one (any of its names) is refused with
 * the path to change instead.
 */
export async function checkDefinitionWrite(app: App, spaceId: string, path: string, text: string, mode: "replace" | "append" | undefined) {
  if (!isDefinitionPath(path) && !isCatalogPath(path)) return;
  if (mode === "append") throw new HttpError(400, `${isCatalogPath(path) ? "数据源目录" : "口径条目"}不追加：读出整份，把新的内容改进对应的地方（字段含义、筛选、最近确认），用 mode=replace 整份写回`);
  if (!isDefinitionPath(path)) return;
  const here = clean(path);
  const head = parseDefinition(here, text);
  const file = here.split("/").pop()!.replace(/\.md$/i, "");
  const keys = new Set([head.object, file, ...head.aliases].map(definitionKey).filter(Boolean));
  const other = (await entries(app, [spaceId])).find((d) => d.path.replace(/\.md$/i, "") !== here.replace(/\.md$/i, "") && d.keys.some((k) => keys.has(k)));
  if (other) throw new HttpError(409, `这个对象已经有口径条目：${other.path}（src:${other.id}）。改那一份；同一个对象换了叫法就把新叫法写进它的“别名”`);
}

/**
 * Whether a space has data work to keep definitions for: data looked up there (the sweep's records), or
 * a data-source catalog or entries filed there. Without it nothing about definitions is asked or shown.
 */
export async function dataActive(app: App, spaces: string[]): Promise<boolean> {
  if (!spaces.length) return false;
  const list = JSON.stringify([...new Set(spaces)]);
  return !!await one(app.db, "select 1 from data_queries where space_id in (select value from json_each(?)) limit 1", list)
    || !!await one(app.db, `select 1 from sources where kind = 'work' and deleted_at is null and space_id in (select value from json_each(?)) and (uri = 'work/${CATALOG_PATH}' or uri like 'work/${DEF_DIR}/%') limit 1`, list);
}

/** Sections of the catalog that are dated additions (“11 月 27 日取数核验补充”): to be folded into entries and removed. */
export function datedSections(text: string): string[] {
  return [...text.matchAll(/^#{2,4}\s+(.+)$/gm)].map((m) => m[1].trim()).filter((h) => /(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{1,2}[-/]\d{1,2})/.test(h) && /补充|核验|更新|追加|新增|记录/.test(h));
}

/** The catalog of a space, when there is one. */
export async function catalogOf(app: App, spaceId: string) {
  const r = await one<{ id: string; text: string; meta: string }>(app.db, "select id, text, meta from sources where kind = 'work' and deleted_at is null and space_id = ? and uri = ?", spaceId, `work/${CATALOG_PATH}`);
  return r ? { id: r.id, text: r.text, meta: json<Record<string, unknown>>(r.meta, {}) } : null;
}

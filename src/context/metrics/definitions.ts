import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { HttpError, json } from "../../core/util.ts";
import { spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { readableSourceIds } from "../../kernel/identity/visibility.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { clashes, keysFor, matching, mention, nameIssues, tableName, tableOf, verifyIdentity, type Subject } from "./identity.ts";
import { citeCounts } from "../sources/links/cites.ts";
import { acceptsDefinitions } from "../wiki/outline/records.ts";
import { publishedDefinition } from "../wiki/records/indexed.ts";

export { definitionKey } from "./identity.ts";

/**
 * Data definitions (口径条目): one Wiki document per data object. The compatibility index
 * keeps the original id, `数据/口径/<系统>/<对象>.md` key, line numbers and write revision.
 * A published document remains readable after its outline stops accepting new definitions.
 * The data-source catalog (`数据/数据源目录.md`) stays an overview of the systems and
 * points at these. The host knows only the generic shape (built-in skill data-sources): which system,
 * what the object is, fields and values, filters, when it was last confirmed. Names of platforms,
 * tables or events are the owner's data and never in code.
 *
 * A table is unique by its full name within one space. Its other names can be used for discovery only.
 */

export const DEF_DIR = "数据/口径";
export const CATALOG_PATH = "数据/数据源目录.md";
/** Per-lookup details and timed collection logs: kept and citable, not searched (sources/work.ts). */
export const PROCESS_DIRS = ["数据/查数/", "数据/采集/"];

const clean = (path: string) => path.replace(/\\/g, "/").replace(/^work\//, "").replace(/^\/+/, "");
export const isDefinitionPath = (path: string) => clean(path).startsWith(`${DEF_DIR}/`) && clean(path).length > DEF_DIR.length + 1;
export const isCatalogPath = (path: string) => clean(path) === CATALOG_PATH || clean(path) === CATALOG_PATH.replace(/\.md$/, "");

export type DefinitionHead = Subject & { system: string; lastConfirmed: string | null; /** What its 待确认 section lists: sources disagree, and later evidence is to settle it. */ unsettled: string[] };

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
  const header = text.split(/^(?:#{2,}\s|[ \t]*(?:`{3,}|~{3,}))/m, 1)[0];
  const lines = (label: string) => [...header.matchAll(new RegExp(`^[ \\t]*[-*]?[ \\t]*\\**${label}\\**[ \\t]*[:：][ \\t]*\\**[ \\t]*(.*)$`, "gm"))].map(m => m[1].trim());
  const line = (label: string) => lines(label)[0] ?? "";
  const title = /^#[ \t]+(.+)$/m.exec(header)?.[1]?.trim() ?? "";
  const kind = line("种类");
  const table = tableOf(path, kind, title, [...lines("完整表名"), ...lines("表名")].filter(Boolean).join("\n"));
  const confirmed = /^(\d{4}-\d{2}-\d{2})/.exec(line("最近确认"))?.[1] ?? null;
  return {
    system: line("系统") || (p.length > 1 ? p[0] : ""),
    object: title || p[p.length - 1],
    kind, ...(table && { table }),
    aliases: line("别名").split(/[、,，;；]/).map((a) => a.trim()).filter(Boolean),
    lastConfirmed: confirmed,
    unsettled: unsettledPoints(text),
  };
}

type EntryRow = { id: string; space_id: string; uri: string; title: string; text: string; updated_at: string; visibility: string; meta: string };
export type Definition = DefinitionHead & { id: string; spaceId: string; path: string; updatedAt: string; keys: string[]; restricted: boolean; item: string | null };

type Bodies = Map<string, Pick<EntryRow, "text" | "meta">>;
const entries = async (app: App, spaces: string[] | null, forWrite = false, bodies?: Bodies) => {
  const enabled = new Map<string, boolean>();
  return (await all<EntryRow & { published: number }>(app.db, `select id, space_id, uri, title, text, updated_at, visibility, meta,
    ${forWrite ? "1" : publishedDefinition} as published from sources where kind = 'work' and deleted_at is null and (? = 1 or visibility <> 'private') and uri like 'work/${DEF_DIR}/%'
    ${spaces ? "and space_id in (select value from json_each(?))" : ""} order by uri`, forWrite ? 1 : 0, ...(spaces ? [JSON.stringify(spaces)] : [])))
    .filter(r => {
      // 未接管的旧稿只在已收录的空间盘点。写前查重始终包括旧稿和受限原件。
      if (forWrite || r.published) return true;
      if (!enabled.has(r.space_id)) enabled.set(r.space_id, acceptsDefinitions(app, r.space_id));
      return enabled.get(r.space_id);
    })
    .map((r): Definition => {
      const path = r.uri.slice(5);
      const head = parseDefinition(path, r.text);
      bodies?.set(r.id, { text: r.text, meta: r.meta });
      return { ...head, id: r.id, spaceId: r.space_id, path, updatedAt: r.updated_at, keys: keysFor(head, path), item: json<{ links?: { item?: string } }>(r.meta, {}).links?.item ?? null, restricted: r.visibility !== "space" };
    });
};

/** Readers see neither names nor collisions from entries outside their current access. */
async function accessible(app: App, spaces: string[] | null, user: string | readonly string[], bodies?: Bodies) {
  if (!contextActive("definitions") || spaces?.length === 0) return [];
  const scope = await spacesWithCapabilityFor(app, typeof user === "string" ? [user] : user, "sources.view");
  const allowed = scope ? scope.filter(s => !spaces || spaces.includes(s)) : spaces;
  if (allowed?.length === 0) return [];
  const list = await entries(app, allowed, false, bodies);
  const ids = await readableSourceIds(app, user, list.map(d => d.id));
  return list.filter(d => ids.has(d.id));
}

export const readableDefinitions = (app: App, spaces: string[] | null, user: string | readonly string[]) =>
  accessible(app, spaces, user);

export async function listDefinitions(app: App, spaces: string[] | null, user: string, texts?: Map<string, string>) {
  const bodies: Bodies = new Map();
  const list = await accessible(app, spaces, user, bodies);
  const ids = list.map(d => d.id);
  const uses = await citeCounts(app, ids), issues = nameIssues(list);
  const { preview } = await import("./definition/quality.ts");
  const { flagsFromMeta } = await import("../sources/guard.ts");
  const { notesOf } = await import("../sources/intake/attention.ts");
  const notes = await notesOf(app, ids);
  return list.map(d => {
    const body = bodies.get(d.id)!;
    // 正文与清单出自同一版查询，只交出经过逐条核权的部分。
    texts?.set(d.id, body.text);
    const held = flagsFromMeta(body.meta).length || notes.get(d.id)?.some(n => ["wrong", "exclude", "outdated"].includes(n.kind));
    return { ...d, uses: uses.get(d.id) ?? 0, nameIssues: issues.get(d.id) ?? [],
      layout: held ? null : preview(d.path, body.text) };
  });
}

/** The entries with something in their 待确认 section, latest first. */
export async function unsettledDefinitions(app: App, spaces: string[] | null, user: string) {
  const list = await readableDefinitions(app, spaces, user);
  return list.filter(d => d.unsettled.length).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(d => ({ id: d.id, title: d.object, uri: "work/" + d.path, updated_at: d.updatedAt }));
}

/** Only a unique, qualified table or a non-table object can select a target for an update. */
export async function findDefinition(app: App, spaces: string[] | null, name: string, user: string) {
  const results = matching(await readableDefinitions(app, spaces, user), name);
  const d = results[0];
  return results.length === 1 && (!d.table || d.table.name === tableName(name)) ? d : null;
}

export async function definitionsNamed(app: App, spaceId: string, text: string, user: string, limit = 20): Promise<Definition[]> {
  const said = text.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》]/g, "").replace(/\s*\.\s*/g, ".");
  const list = await readableDefinitions(app, [spaceId], user);
  const identified = new Set(list.flatMap(d => d.table?.name ? [d.table.name] : [])), compact = said.replace(/\s+/g, "");
  return list.map(d => ({ d, n: mention(d, d.table ? said : compact, identified) }))
    .filter(x => x.n).sort((a, b) => b.n - a.n).slice(0, limit).map(x => x.d);
}

/** Lookup returns all candidates. Callers that intend to write use identityMatches instead. */
export async function matchingDefinitions(app: App, spaceId: string, names: string[], user: string) {
  const list = await readableDefinitions(app, [spaceId], user);
  return [...new Set(names.flatMap(name => matching(list, name)))];
}

export async function identityMatches(app: App, spaceId: string, subjects: { path: string; head: Subject }[]) {
  const list = await entries(app, [spaceId], true);
  return list.filter(d => subjects.some(s => clashes(s.head, s.path, d)));
}

/** A replacement also checks the identity of the previous revision at the same path. */
export async function checkDefinitionWrite(app: App, spaceId: string, path: string, text: string, mode: "replace" | "append" | undefined, moving?: { id: string; uri: string }) {
  if (!isDefinitionPath(path) && !isCatalogPath(path)) return;
  if (mode === "append") throw new HttpError(400, `${isCatalogPath(path) ? "数据源目录" : "口径条目"}不追加：读出整份，把新的内容改进对应的地方（字段含义、筛选、最近确认），用 mode=replace 整份写回`);
  if (!isDefinitionPath(path)) return;
  const here = clean(path);
  const head = parseDefinition(here, text);
  const list = await entries(app, [spaceId], true);
  const prior = moving && isDefinitionPath(moving.uri) ? parseDefinition(moving.uri, text) : list.find(d => d.path === here);
  verifyIdentity(head, prior);
  const other = list.find(d => d.id !== moving?.id && d.path !== here && clashes(head, here, d));
  if (other?.restricted) throw new HttpError(409, "已有受限条目。请让有权核实的维护者处理");
  if (other?.table) throw new HttpError(409, `这个完整表名已经有口径条目：${other.path}（src:${other.id}）。请核实后改原条目`);
  if (other) throw new HttpError(409, `这个对象已经有口径条目：${other.path}（src:${other.id}）。改那一份；同一个对象换了叫法就把新叫法写进它的“别名”`);
}

/**
 * 检索提示也服务有查数记录、旧稿或数据源目录的空间。写入资格另按提纲判断。
 */
export async function dataActive(app: App, spaces: string[]): Promise<boolean> {
  if (!spaces.length) return false;
  const list = JSON.stringify([...new Set(spaces)]);
  return !!await one(app.db, "select 1 from data_queries where space_id in (select value from json_each(?)) limit 1", list)
    || !!await one(app.db, `select 1 from sources where kind = 'work' and deleted_at is null and space_id in (select value from json_each(?)) and (uri = 'work/${CATALOG_PATH}' or uri like 'work/${DEF_DIR}/%') limit 1`, list)
    || spaces.some(space => acceptsDefinitions(app, space));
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

import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { scopeFor } from "../../../core/users.ts";
import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { classExclusion, closedClassRules } from "../../../kernel/modules/context-classes.ts";

export type PageRef = { spaceId: string; slug: string };
/** Names every repository's Wiki has: the same one elsewhere says nothing. */
const COMMON = new Set(["index", "readme", "overview", "home", "summary", "intro"]);
const SHOWN = 6;

/** 同一空间里，路径或标题相同，或像读页时那样，末段只对应一页。 */
export function matchesShelved(pages: { slug: string; title: string }[], slug: string, title: string) {
  if (pages.some(p => p.slug === slug || p.title.trim() === title.trim())) return true;
  const name = slug.split("/").at(-1)!;
  return !COMMON.has(name) && pages.filter(p => p.slug.endsWith(`/${name}`)).length === 1;
}

/**
 * The page meant by a path that is not there. A link is written without its space and followed from another one,
 * or the name is remembered and the folder is not: in two weeks half the paths not found named a page that way.
 * `one` is the page it can only be: the only one of that name in the space or, where no space was named, the only
 * one of that path the run may read. Otherwise `others` are those it may be.
 */
export async function nearPages(app: App, userId: string, spaces: string[] | null | undefined, asked: PageRef & { /** The caller said which space. */ named: boolean }): Promise<{ one?: PageRef; others: PageRef[] }> {
  const name = asked.slug.split("/").at(-1)!;
  const readable = await scopeFor(app, userId, spaces ?? null), closed = classExclusion(closedClassRules("pages"), { kind: "kind", slug: "slug" });
  const rows: PageRef[] = [];
  for (const { space_id: spaceId, slug } of await all<{ space_id: string; slug: string }>(app.db, `select space_id, slug from pages where (slug = ? or slug like ? escape '\\')
    and (? is null or space_id in (select value from json_each(?))) ${closed ? `and ${closed.sql}` : ""} order by space_id, slug limit 200`,
    asked.slug, `%/${name.replace(/[\\%_]/g, (c) => `\\${c}`)}`, readable && JSON.stringify(readable), readable && JSON.stringify(readable), ...(closed?.params ?? [])))
    if (!(spaceId === asked.spaceId && slug === asked.slug) && !await isHiddenPrivate(app, userId, "page", `${spaceId}/${slug}`)) rows.push({ spaceId, slug });
  const common = COMMON.has(name), there = rows.filter((r) => r.slug === asked.slug), here = common ? [] : rows.filter((r) => r.spaceId === asked.spaceId);
  if (!asked.named && there.length === 1 && !COMMON.has(asked.slug)) return { one: there[0], others: [] };
  if (here.length === 1 && (asked.named || !there.length)) return { one: here[0], others: [] };
  return { others: [...there, ...here, ...(common ? [] : rows.filter((r) => !there.includes(r) && !here.includes(r)))].slice(0, SHOWN) };
}

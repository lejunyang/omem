import { MAX_SECTIONS, MIN_SECTIONS } from "../../../../context/wiki/outline/schema.ts";
import { isIndex } from "../../../../context/wiki/pages/kind.ts";
import { aliasesOf } from "../../../../context/wiki/pages/storage.ts";
import { CROWDED_PAGES, extractLinks, folderOf, organizeNeeds } from "../../../../context/wiki/store.ts";
import { grouped, type WikiCopy, type WikiPage } from "./copy.ts";

/** What the planner's and the organizer's instructions ask for; they are texts, so the numbers stand here once more. */
const MAX_DEPTH = 3, MIN_PAGES = 3;

/**
 * The hard rules of a Wiki's directory, those a program can decide:
 * `sections` three to six of them; `depth` folders at most three deep; `small` a folder has three pages or more, those
 * below it included; `crowded` not more pages directly in one folder than the organizer lets be; `names` no two pages
 * and no two sections called the same; `unreachable` a page in no section that nothing in the directory leads to;
 * `links` a link to a page of this space that is not there.
 */
export type Rule = "sections" | "depth" | "small" | "crowded" | "names" | "unreachable" | "links";
/** `at`: the page or the folder; empty for the Wiki as a whole. */
export type Fault = { rule: Rule; at: string; why: string };

const foldersOf = (slug: string) => { const all: string[] = []; for (let f = folderOf(slug); f; f = folderOf(f)) all.push(f); return all; };
const sameName = (name: string) => name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();

function names<T>(items: T[], nameOf: (item: T) => string, at: (item: T) => string, what: string): Fault[] {
  return grouped(items, item => sameName(nameOf(item))).filter(same => same.length > 1).flatMap(same => same.map(item => ({ rule: "names" as const, at: at(item), why: `${same.length} 个${what}都叫「${nameOf(item)}」` })));
}

export function checkShape({ spaceId, sections, pages }: WikiCopy): Fault[] {
  const known = new Map<string, WikiPage>();
  for (const p of pages) for (const alias of aliasesOf(p.meta)) known.set(alias, p);
  for (const p of pages) known.set(p.slug, p);
  // A link to another space cannot be told from here.
  const links = (p: WikiPage) => extractLinks(p.body).map(to => to.startsWith(`${spaceId}:`) ? to.slice(spaceId.length + 1) : to).filter(to => !to.includes(":"));

  // A section nothing was written for is a folder with nothing in it.
  const count = new Map(sections.map(s => [s.folder, 0]));
  for (const p of pages) for (const f of foldersOf(p.slug)) count.set(f, (count.get(f) ?? 0) + (isIndex(p.slug, p.meta.kind) ? 0 : 1));
  const folders = [...count].sort(([a], [b]) => a < b ? -1 : 1);

  const inSection = (p: WikiPage) => sections.some(s => s.id === p.meta.section || p.slug.startsWith(`${s.folder}/`));
  // From the sections and the folders' own pages, along the links.
  const reached = new Set(pages.filter(p => inSection(p) || isIndex(p.slug, p.meta.kind)));
  for (const p of reached) for (const to of links(p)) if (known.has(to)) reached.add(known.get(to)!);

  return [
    ...(sections.length < MIN_SECTIONS || sections.length > MAX_SECTIONS ? [{ rule: "sections" as const, at: "", why: `有 ${sections.length} 个栏目，应当是 ${MIN_SECTIONS} 到 ${MAX_SECTIONS} 个` }] : []),
    ...folders.filter(([f]) => f.split("/").length > MAX_DEPTH).map(([f]) => ({ rule: "depth" as const, at: f, why: `${f.split("/").length} 层，最多 ${MAX_DEPTH} 层` })),
    ...folders.filter(([, n]) => n < MIN_PAGES).map(([f, n]) => ({ rule: "small" as const, at: f, why: `只有 ${n} 页，至少 ${MIN_PAGES} 页` })),
    ...organizeNeeds(pages).crowded.map(c => ({ rule: "crowded" as const, at: c.folder, why: `直接放了 ${c.count} 页，最多 ${CROWDED_PAGES} 页` })),
    ...names(sections, s => s.name, s => s.folder, "栏目"),
    ...names(pages, p => p.meta.title, p => p.slug, "页面"),
    ...pages.filter(p => !reached.has(p)).map(p => ({ rule: "unreachable" as const, at: p.slug, why: "不在哪个栏目里，目录和栏目里的页也没有链接过来" })),
    ...pages.flatMap(p => links(p).filter(to => !known.has(to)).map(to => ({ rule: "links" as const, at: p.slug, why: `链接到不存在的页 ${to}` }))),
  ];
}

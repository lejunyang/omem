/**
 * 页面属于哪个栏目：写在页面文件的 frontmatter（`section`）里，写页面时记进 pages.section。
 * 规划和目录里的页数、复查周期都从这里来。
 */
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { registerContextInjection, registerContextPredicate } from "../../../kernel/modules/context-registry.ts";
import type { InjectionInput } from "../../../kernel/modules/context-types.ts";
import { fileSection } from "../pages/search-rows.ts";
import { sectionIndex } from "./browse.ts";
import { contentsNote } from "./contents.ts";
import type { Section } from "./schema.ts";
import { listSections } from "./sections.ts";

const DAY = 86_400_000;

export async function sectionPages(app: App, spaceId: string, sharedOnly = false) {
  return (await all<{ id: string; slug: string; kind: string; title: string; hash: string; updated_at: string; section: string | null }>(app.db,
    `select id, slug, kind, title, hash, updated_at, section from pages where space_id = ? and (? = 0 or (visibility <> 'private'
      and not exists (select 1 from erasure_items e where e.kind='page' and e.ref=pages.id and e.state in ('rewrite','masked','hidden'))))`,
    spaceId, sharedOnly ? 1 : 0)).map(({ updated_at, section, ...p }) =>
    // 升级前的旧页在对账补上之前先从文件里读。
    ({ ...p, updatedAt: updated_at, section: (section ?? fileSection(app, spaceId, p.slug)) || null }));
}

/** 每个栏目有多少页。 */
export async function sectionCounts(app: App, spaceId: string) {
  const counts = new Map<string, number>();
  for (const { section } of await sectionPages(app, spaceId, true)) if (section) counts.set(section, (counts.get(section) ?? 0) + 1);
  return counts;
}

/** 栏目写了 recheck、到期还没改过也没查过的页。`checked`：每页上次巡检的时间。 */
export async function sectionRechecks(app: App, spaceId: string, checked: Record<string, string>, at: number) {
  const days = new Map(listSections(app, spaceId).flatMap(s => s.recheck ? [[s.id, { days: s.recheck, name: s.name }] as const] : []));
  if (!days.size) return [];
  return (await sectionPages(app, spaceId)).flatMap(p => {
    const due = days.get(p.section ?? "");
    const since = Math.max(Date.parse(p.updatedAt), Date.parse(checked[p.slug]) || 0);
    return due && at - since >= due.days * DAY ? [{ slug: p.slug, since, note: `已到栏目「${due.name}」规定的 ${due.days} 天复查周期` }] : [];
  });
}

const line = (s: Section, pages: number) => `- ${s.name}（${s.folder}/，${pages} 页）：${s.when}${contentsNote(s)}`;

/** 每次运行环境里的那几行：有哪些栏目、什么时候看、各多少页。 */
export async function outlineDirectory(app: App, spaceId: string, canList = true) {
  const sections = listSections(app, spaceId), counts = await sectionCounts(app, spaceId);
  return ["## 这个空间的 Wiki 栏目（问题对得上就先看里面的页，用 list_pages 按目录列）", "", sectionIndex(sections, s => line(s, counts.get(s.id) ?? 0), 1600, canList)].join("\n");
}

export function registerOutlineInjection() {
  // 没有提纲的空间一个字都不加。
  registerContextPredicate<"environment", InjectionInput<"environment">>("pages", "pages.outline", "environment", "WikiOutlineEnvironmentInput",
    ({ app, spaceId }) => listSections(app, spaceId).length > 0);
  registerContextInjection<"environment", InjectionInput<"environment">>("pages", "pages.outline", "environment", "WikiOutlineEnvironmentInput", {
    mode: "sync", render: ({ app, spaceId, tools }) => outlineDirectory(app, spaceId, tools.has("list_wiki_sections")),
  });
}

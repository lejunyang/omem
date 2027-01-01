/** 网页上打开一栏：页面和各自写的字段，旁边是现查的内容（docs/v2/context/wiki-outline.md“打开一栏”）。 */
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { maskedPages } from "../pages/navigation.ts";
import { listPages } from "../pages/storage.ts";
import { openContents } from "./contents.ts";
import { filedAs } from "./filing.ts";
import { sectionPages } from "./pages.ts";
import { listSections } from "./sections.ts";
import { filterPages, pageFields, type FieldFilter } from "./values.ts";

export async function openSection(app: App, user: string, space: string, id: string, filters?: FieldFilter[]) {
  const sections = listSections(app, space), section = sections.find(s => s.id === id);
  if (!section) throw new HttpError(404, "没有这个栏目");
  const filed = new Map((await sectionPages(app, space)).flatMap(p => sections.some(s => s.id === p.section) ? [[p.slug, p] as const] : []));
  const masked = new Set(await maskedPages(app, space));
  const visible = (await listPages(app, space, user)).filter(p => !masked.has(`${space}/${p.slug}`) && !closedClassOf("pages", p));
  const pages = visible.filter(p => filed.get(p.slug)?.section === id);
  /** 这个目录归哪一栏管，子栏目优先。 */
  const keeper = (slug: string) => sections.filter(s => slug.startsWith(`${s.folder}/`)).sort((a, b) => b.folder.length - a.folder.length)[0];
  const values = await pageFields(app, space, section, pages.map(p => filed.get(p.slug)!));
  const kept = filters ? filterPages(section, pages, values, filters) : { pages, unsaid: 0 };
  return {
    section, total: pages.length, unsaid: kept.unsaid,
    /** 放在这个目录下、还没归到任何一栏的。新建的栏目对着老目录时，不说就像是丢了页面。 */
    unfiled: visible.filter(p => !filed.has(p.slug) && keeper(p.slug) === section && filedAs(space, p)).length,
    pages: kept.pages.map(({ slug, title, summary, updatedAt, staleSources, visibility }) =>
      ({ slug, title, summary, updatedAt, stale: staleSources, ...(visibility && { visibility }), ...(values.has(slug) && { fields: values.get(slug) }) })),
    contents: await openContents({ app, readers: [user], spaces: null, tools: null }, space, section, 50),
  };
}

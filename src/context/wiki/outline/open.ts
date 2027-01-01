/** 网页上打开一栏：页面和各自写的字段，旁边是现查的内容（docs/v2/context/wiki-outline.md“打开一栏”）。 */
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { maskedPages } from "../pages/navigation.ts";
import { listPages } from "../pages/storage.ts";
import { openContents } from "./contents.ts";
import { sectionPages } from "./pages.ts";
import { listSections } from "./sections.ts";
import { filterPages, pageFields, type FieldFilter } from "./values.ts";

export async function openSection(app: App, user: string, space: string, id: string, filters?: FieldFilter[]) {
  const section = listSections(app, space).find(s => s.id === id);
  if (!section) throw new HttpError(404, "没有这个栏目");
  const inside = new Map((await sectionPages(app, space)).filter(p => p.section === id).map(p => [p.slug, p]));
  const masked = new Set(await maskedPages(app, space));
  const pages = (await listPages(app, space, user)).filter(p => inside.has(p.slug) && !masked.has(`${space}/${p.slug}`) && !closedClassOf("pages", p));
  const values = await pageFields(app, space, section, pages.map(p => inside.get(p.slug)!));
  const kept = filters ? filterPages(section, pages, values, filters) : { pages, unsaid: 0 };
  return {
    section, total: pages.length, unsaid: kept.unsaid,
    pages: kept.pages.map(({ slug, title, summary, updatedAt, staleSources, visibility }) =>
      ({ slug, title, summary, updatedAt, stale: staleSources, ...(visibility && { visibility }), ...(values.has(slug) && { fields: values.get(slug) }) })),
    contents: await openContents({ app, readers: [user], spaces: null, tools: null }, space, section, 50),
  };
}

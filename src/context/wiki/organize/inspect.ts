/** 目录检查只读已公开的页头。提纲指定位置，内容是否值得拆分由整理者判断。 */
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { sha256 } from "../../../core/util.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { classify, closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { normalizePageText } from "../checks.ts";
import { applies } from "../outline/fields.ts";
import { sectionPages } from "../outline/pages.ts";
import { editableOutline } from "../outline/sections.ts";
import { isIndex } from "../pages/kind.ts";
import { CROWDED_PAGES, folderOf, LOOSE_PAGES } from "../store.ts";

/** 同一栏目直属页达到这个数，留给整理者判断有没有多个主题。已有主题目录沿用普通的拥挤检查。 */
export const FLAT_REVIEW = 6;
const filters = ["misplaced", "unfiled", "flat", "duplicate"] as const;
export type DirectoryFlag = typeof filters[number];
export const organizationQuery = z.strictObject({
  filter: z.enum(["all", ...filters]).default("all"),
  offset: z.coerce.number().int().min(0).default(0), q: z.string().trim().max(200).default(""),
});
export const organizationInput = z.strictObject({
  base: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  focus: z.string().trim().max(1000).optional(),
});
type Entry = Awaited<ReturnType<typeof sectionPages>>[number];
export type Candidate = Entry & { example: boolean; guide?: boolean; flags: DirectoryFlag[]; key: string; parent: string; subject: string };

/** 案例由上下文种类识别，旧案例未必写了 kind=case。不可用的模块、插件专页和独立记录不参加。 */
export function directoryClass(space: string, slug: string, kind: string) {
  if (isIndex(slug, kind) || closedClassOf("pages", { slug, kind })) return;
  const classes = classify("pages", { slug, kind });
  if (classes.length === 1 && classes[0] === "cases") return "case";
  if (applies(space, slug, kind)) return "article";
}

export const trimFolder = (f: string) => f.replace(/^\/+|\/+$/g, "");

export async function inspectOrganization(app: App, space: string) {
  const { sections, base: outline } = editableOutline(app, space);
  const heads = await sectionPages(app, space, true);
  const byId = new Map(sections.map(s => [s.id, s]));
  const folders = new Map<string, Set<string>>();
  for (const s of sections) {
    const folder = trimFolder(s.folder);
    if (!folders.has(folder)) folders.set(folder, new Set());
    folders.get(folder)!.add(s.id);
  }
  const under = (folder: string) => {
    for (let d = folder; d; d = folderOf(d)) if (folders.has(d)) return folders.get(d);
  };
  const pages: Candidate[] = [], counts = new Map<string, number>(), titles = new Map<string, number>();
  for (const h of heads) {
    const cls = directoryClass(space, h.slug, h.kind);
    if (!cls) continue;
    const parent = folderOf(h.slug), subject = normalizePageText(h.title) || h.title.trim();
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
    if (subject) titles.set(subject, (titles.get(subject) ?? 0) + 1);
    pages.push({ ...h, example: cls === "case", parent, subject, flags: [], key: "" });
  }
  pages.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const totals = { misplaced: 0, unfiled: 0, flat: 0, duplicate: 0 };
  for (const p of pages) {
    const s = p.section ? byId.get(p.section) : undefined;
    if (sections.length && !s) p.flags.push("unfiled");
    if (s && (!under(p.parent)?.has(s.id) || (s.kind === "case") !== p.example)) p.flags.push("misplaced");
    const size = counts.get(p.parent)!;
    if (!p.parent ? size >= LOOSE_PAGES : size > CROWDED_PAGES || folders.has(p.parent) && size >= FLAT_REVIEW)
      p.flags.push("flat");
    if ((titles.get(p.subject) ?? 0) > 1) p.flags.push("duplicate");
    for (const flag of p.flags) totals[flag]++;
    p.key = sha256(JSON.stringify([p.id, p.hash, p.flags]));
  }
  // 目录导读单独交给整理者核对，不与知识页一起计数，也不把首页挪进栏目。
  const guides: Candidate[] = heads.flatMap(h => {
    if (h.slug === "index" || !isIndex(h.slug, h.kind) || closedClassOf("pages", h)) return [];
    const parent = folderOf(h.slug);
    return [{ ...h, example: false, guide: true, parent, subject: h.title, flags: [] as DirectoryFlag[],
      key: sha256(JSON.stringify([h.id, h.hash])) }];
  }).sort((a, b) => a.slug.localeCompare(b.slug));
  const all = [...pages, ...guides];
  const base = sha256(JSON.stringify([outline, all.map(p => p.key)]));
  return { space, sections, byId, outline, pages, heads, totals, base, under, guides, all };
}
export type Inspection = Awaited<ReturnType<typeof inspectOrganization>>;

export const organizing = (app: App, space: string) => one<{ id: string }>(app.db,
  "select id from runs where kind = 'wiki-organize' and space_id = ? and status in ('queued','running') limit 1", space);

export async function organizationReview(app: App, space: string, user: string, q: z.output<typeof organizationQuery>) {
  await requirePerm(app, user, "wiki.view", space);
  await requirePerm(app, user, "wiki.write", space);
  const { pages, base, byId, totals, guides } = await inspectOrganization(app, space);
  const word = q.q.normalize("NFKC").toLowerCase();
  const matches = pages.filter(p => {
    if (q.filter === "all" ? !p.flags.length : !p.flags.includes(q.filter)) return false;
    const s = byId.get(p.section ?? "");
    return !word || [p.slug, p.title, s?.name, s?.folder].some(t => t?.normalize("NFKC").toLowerCase().includes(word));
  });
  const rows = matches.slice(q.offset, q.offset + 30).map(({ slug, title, flags, section }) => {
    const s = byId.get(section ?? "");
    return { slug, title, flags, ...(s && { section: s.name, folder: s.folder }) };
  });
  const next = q.offset + rows.length;
  return { total: pages.length, guides: guides.length, base, ...totals, rows, matches: matches.length,
    ...(next < matches.length && { next }), running: (await organizing(app, space))?.id };
}

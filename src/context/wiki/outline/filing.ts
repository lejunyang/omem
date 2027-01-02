/** 旧页按人选定的栏目归档。路径、正文、问法、时间和引用均保留，不替写作者确认旧知识。 */
import { relative } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { dbTurn, run, tx } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { classify, closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { indexItems } from "../../search/rows/store.ts";
import { isIndex } from "../pages/kind.ts";
import { installPage, pageConflict, requireRevision, snapshot, type Snapshot } from "../pages/revision.ts";
import { checkSlug, pageFile, parsePage, serializePage } from "../pages/storage.ts";
import { fieldKinds } from "./field-list.ts";
import { applies } from "./fields.ts";
import { evidenceText } from "../pages/links.ts";
import { checkSectionWrite } from "./inspection.ts";
import { sectionPages } from "./pages.ts";
import { sectionIdSchema } from "./schema.ts";
import { editableOutline } from "./sections.ts";

const LIMIT = 30;
export const filingQuery = z.strictObject({
  q: z.string().trim().max(200).default(""), after: z.string().max(500).optional(),
});
export const filingChange = z.strictObject({
  base: z.string().regex(/^[a-f0-9]{64}$/), section: sectionIdSchema,
  pages: z.array(z.strictObject({ slug: z.string().min(1).max(500), revision: z.string().min(1).max(100) })).min(1).max(LIMIT),
});

/** 归栏时算案例还是普通知识页，都不是的不归。 */
export function filedAs(space: string, p: { slug: string; kind: string }): "case" | "page" | undefined {
  if (isIndex(p.slug, p.kind) || closedClassOf("pages", p)) return;
  const classes = classify("pages", p);
  return classes.length === 1 && classes[0] === "cases" ? "case" : applies(space, p.slug, p.kind) ? "page" : undefined;
}

async function inventory(app: App, space: string) {
  const { sections, base } = editableOutline(app, space);
  const ids = new Set(sections.map(s => s.id));
  const open = (await sectionPages(app, space, true)).flatMap(p => {
    const as = filedAs(space, p);
    return as ? [{ ...p, example: as === "case", filed: !!p.section && ids.has(p.section) }] : [];
  });
  return { base, sections, total: open.length, pending: open.filter(p => !p.filed) };
}

type OldPage = Awaited<ReturnType<typeof inventory>>["pending"][number];
function readCurrent(app: App, space: string, p: OldPage) {
  const file = pageFile(app, space, checkSlug(p.slug)), prior = snapshot(file, p.id);
  if (!prior) return;
  const { meta, body } = parsePage(prior.text);
  if (meta.visibility === "private" || sha256(serializePage(meta, body)) !== p.hash) return;
  return { file, prior, body };
}

export async function filingReview(app: App, space: string, user: string, query: z.output<typeof filingQuery>) {
  await requirePerm(app, user, "wiki.view", space);
  const { total, pending, base } = await inventory(app, space);
  const matches = pending.filter(p => `${p.slug} ${p.title}`.toLowerCase().includes(query.q.toLowerCase()));
  const batch = matches.filter(p => !query.after || p.slug > query.after).sort((a, b) => a.slug < b.slug ? -1 : 1);
  const rows = batch.slice(0, LIMIT).map(p => ({
    slug: p.slug, title: p.title, example: p.example, orphan: !!p.section, revision: readCurrent(app, space, p)?.prior.revision,
  }));
  return { base, total, pending: pending.length, orphans: pending.filter(p => p.section).length, matches: matches.length,
    rows, ...(batch.length > LIMIT && { after: rows.at(-1)!.slug }) };
}

/** Preserve the body byte-for-byte, including hand-written blank lines. */
function withSection(text: string, section: string) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(text);
  if (!front) return `---\nsection: ${JSON.stringify(section)}\n---\n${text}`;
  const doc = YAML.parseDocument(front[1]);
  if (doc.errors.length || !YAML.isMap(doc.contents)) throw new HttpError(409, "页面头部格式有误，请先修复");
  doc.set("section", section);
  return `---\n${doc.toString()}---${front[2]}${text.slice(front[0].length)}`;
}

export async function filePages(app: App, space: string, user: string, change: z.output<typeof filingChange>) {
  return dbTurn(async () => {
    await requirePerm(app, user, "wiki.view", space);
    await requirePerm(app, user, "wiki.write", space);
    const current = await inventory(app, space);
    const target = current.sections.find(s => s.id === change.section);
    if (current.base !== change.base || !target) throw new HttpError(409, "目录提纲已变化，请重新选择");
    const available = new Map(current.pending.map(p => [p.slug, p]));
    const files: { id: string; file: string; prior: Snapshot; text: string; hash: string }[] = [];
    for (const { slug, revision } of change.pages) {
      const p = available.get(slug);
      if (!p) throw pageConflict();
      available.delete(slug);
      if (p.example ? target.kind !== "case" : !fieldKinds.includes(target.kind))
        throw new HttpError(400, "案例要归入案例栏目，普通知识页要归入普通知识栏目");
      const file = readCurrent(app, space, p);
      if (!file || file.prior.revision !== revision) throw pageConflict();
      await checkSectionWrite(app, space, slug, p.kind, target.id, await evidenceText(app, file.body), undefined, user);
      const text = withSection(file.prior.text, target.id);
      const { meta, body } = parsePage(text);
      if (meta.section !== target.id || body !== file.body) throw pageConflict();
      files.push({ id: p.id, ...file, text, hash: sha256(serializePage(meta, body)) });
    }
    const saved: { file: string; id: string; prior: Snapshot; installed: Snapshot }[] = [];
    try {
      await tx(app.db, async () => {
        editableOutline(app, space, change.base);
        for (const { file, id, prior, text, hash } of files) {
          const installed = installPage(file, id, prior, text);
          saved.push({ file, id, prior, installed });
          await run(app.db, "update pages set hash=?,section=? where id=? and space_id=?", hash, target.id, id, space);
        }
        await indexItems(app, "pages", files.map(f => f.id));
        await audit(app, user, "wiki.outline.file", space, { section: target.id, pages: files.map(f => f.id) });
        editableOutline(app, space, change.base);
        for (const { file, id, installed } of saved) requireRevision(snapshot(file, id), installed.revision);
      });
    } catch (e) {
      for (const { file, id, prior, installed } of saved) {
        if (snapshot(file, id)?.revision === installed.revision) installPage(file, id, installed, prior.text);
      }
      throw e;
    }
    commitLibrary(app.libraryDir, `${user}: ${space} 归入「${target.name}」${files.length} 页`, files.map(f => relative(app.libraryDir, f.file)));
    await app.emit({ type: "changed", entity: "space", id: space });
    return { count: files.length };
  });
}

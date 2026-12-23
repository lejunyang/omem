/**
 * 空间的收录提纲（docs/v2/context/wiki-outline.md 第 1 节）：每个栏目一份文件，放在 library/<空间>/sections/，
 * 和 SPACE.md 并列，进 Git。文件说了算，数据库里不另存；人也可以直接改文件。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import { commitLibrary } from "../../../core/git.ts";
import { spaceDir } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { checkSlug, pageExists } from "../store.ts";
import { MAX_SECTIONS, sectionIdSchema, sectionSchema, type Section, type SectionPatch } from "./schema.ts";

const sectionsDir = (app: App, spaceId: string) => join(spaceDir(app, spaceId), "sections");

export function issuesText(error: z.ZodError) {
  // 手写的文件多半是漏了一项：说缺什么，不把校验器的英文原话给人看。
  return error.issues.map(i => `${i.path.join(".") || "内容"}：${i.code === "invalid_type" && i.message.endsWith("undefined") ? "没有写" : i.message}`).join("；");
}

/** 一份栏目文件的内容。模板和空间里的栏目是同一种文件。 */
export function parseSection(id: string, raw: string): Section {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const parsed = sectionSchema.safeParse({ ...(m ? YAML.parse(m[1]) : {}), body: raw.slice(m?.[0].length ?? 0) });
  if (!parsed.success) throw new Error(issuesText(parsed.error));
  return { id, ...parsed.data };
}

export function serializeSection({ id: _id, body, ...meta }: Section) {
  const kept = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)));
  return `---\n${YAML.stringify(kept).trim()}\n---\n\n${body.trim()}\n`;
}

const byOrder = (a: Section, b: Section) => (a.order ?? 99) - (b.order ?? 99) || (a.id < b.id ? -1 : 1);

/** 一批栏目文件。写坏的单独列出来，不影响别的栏目。 */
export function readSectionFiles(files: { id: string; raw: string }[]): { sections: Section[]; problems: { id: string; message: string }[] } {
  const sections: Section[] = [], problems: { id: string; message: string }[] = [];
  for (const { id, raw } of files) {
    try { sections.push(parseSection(id, raw)); }
    catch (e) { problems.push({ id, message: (e as Error).message }); }
  }
  return { sections: sections.sort(byOrder), problems };
}

/** 一个目录下的栏目文件。 */
export const readSectionDir = (dir: string) => readSectionFiles((existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".md")) : [])
  .map(file => ({ id: file.slice(0, -3), raw: readFileSync(join(dir, file), "utf8") })));

export const readOutline = (app: App, spaceId: string) => readSectionDir(sectionsDir(app, spaceId));
/** 空间的栏目，按顺序；没有提纲时是空的。 */
export const listSections = (app: App, spaceId: string) => readOutline(app, spaceId).sections;

/** 字段之外的规则：页面类型在这个空间登记过，目录写得合法。 */
export function checkedSection(spaceId: string, s: Section): Section {
  if (!knownKind(spaceId, s.kind)) throw new HttpError(400, `栏目「${s.name}」的页面类型没有登记：${s.kind}`);
  return { ...s, folder: checkSlug(s.folder) };
}

/** 一次写几个栏目，只提交一次。 */
export function writeSections(app: App, spaceId: string, sections: Section[], userId: string, why: string) {
  const dir = sectionsDir(app, spaceId), checked = sections.map(s => checkedSection(spaceId, s));
  mkdirSync(dir, { recursive: true });
  for (const s of checked) writeFileSync(join(dir, `${s.id}.md`), serializeSection(s));
  settle(app, spaceId, userId, why, sections.map(s => s.id));
}

function settle(app: App, spaceId: string, userId: string, why: string, ids: string[]) {
  commitLibrary(app.libraryDir, `${userId}: ${spaceId} 的收录提纲：${why}`);
  audit(app, userId, "wiki.outline", spaceId, { sections: ids, why });
  app.emit({ type: "changed", entity: "space", id: spaceId });
}

/** 新增或改一个栏目：只改给了的字段。 */
export function saveSection(app: App, spaceId: string, id: string, patch: SectionPatch, userId: string): Section {
  const all = listSections(app, spaceId), before = all.find(s => s.id === id);
  if (!before && all.length >= MAX_SECTIONS) throw new HttpError(409, `一份提纲最多 ${MAX_SECTIONS} 个栏目，先合并或删掉一个再加`);
  const merged = { order: Math.max(0, ...all.map(s => s.order ?? 0)) + 1, ...before, ...patch };
  const parsed = sectionSchema.safeParse(Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null)));
  if (!parsed.success) throw new HttpError(400, `栏目没有保存：${issuesText(parsed.error)}`);
  const next = checkedSection(spaceId, { ...parsed.data, id: sectionId(id) });
  if (next.sample && next.sample !== before?.sample && !pageExists(app, spaceId, next.sample)) throw new HttpError(400, `样张页面不存在：${next.sample}`);
  writeSections(app, spaceId, [next], userId, `${before ? "改" : "加"}栏目 ${id}`);
  return next;
}

function sectionId(id: string) {
  const parsed = sectionIdSchema.safeParse(id);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0].message);
  return parsed.data;
}

/** 删掉的栏目，页面还在原处。文件写坏的栏目也能删。 */
export function deleteSection(app: App, spaceId: string, id: string, userId: string) {
  const file = join(sectionsDir(app, spaceId), `${sectionId(id)}.md`);
  if (!existsSync(file)) throw new HttpError(404, `没有栏目 ${id}`);
  rmSync(file);
  settle(app, spaceId, userId, `删栏目 ${id}`, [id]);
}

export function orderSections(app: App, spaceId: string, ids: string[], userId: string) {
  const all = new Map(listSections(app, spaceId).map(s => [s.id, s]));
  if (ids.length !== all.size || new Set(ids).size !== ids.length || ids.some(id => !all.has(id)))
    throw new HttpError(400, `排序要列出现有的全部栏目，各一次：${[...all.keys()].join("、")}`);
  writeSections(app, spaceId, ids.map((id, i) => ({ ...all.get(id)!, order: i + 1 })), userId, "调整顺序");
  return listSections(app, spaceId);
}

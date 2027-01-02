/**
 * 空间的目录提纲（docs/v2/context/wiki-outline.md 第 1 节）：每个栏目一份文件，放在 library/<空间>/sections/，
 * 和 SPACE.md 并列，进 Git。文件说了算，数据库里不另存；人也可以直接改文件。
 */
import { seqFlatMap } from "../../../core/seq.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, setKv } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { spaceDir } from "../../../core/spaces.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { issuesText as argIssues } from "../../../kernel/tools/tool-args.ts";
import { installPage, requireRevision, snapshot, type Snapshot } from "../pages/revision.ts";
import { checkSlug, pageExists } from "../pages/storage.ts";
import { contentProblem } from "./contents.ts";
import { fieldKinds } from "./field-list.ts";
import { sectionDefaults, sectionIdSchema, sectionSchema, type Section, type SectionPatch } from "./schema.ts";
import { searchProblem } from "./search.ts";
import { afterChanges, changedFollowers, resolveWriting, writingKeys } from "./writing.ts";

const sectionsDir = (app: App, spaceId: string) => join(spaceDir(app, spaceId), "sections");

export function issuesText(error: z.ZodError) {
  // 手写的文件多半是漏了一项：说缺什么，不把校验器的英文原话给人看。
  return error.issues.map(i => i.code === "invalid_type" && i.message.endsWith("undefined") ? `${i.path.join(".")}：没有写` : argIssues([i])).join("；");
}

/** 换了写法的几项和现在的名字，见 convert.ts。 */
const renamed: Record<string, string> = { mappings: "fields", definitions: "contents", views: "contents" };

/** 一份栏目文件的内容。模板和空间里的栏目是同一种文件。 */
export function parseSection(id: string, raw: string): Section {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const front: Record<string, unknown> = (m && YAML.parse(m[1])) ?? {}, old = Object.keys(renamed).filter(k => k in front);
  // 当成不认识的项跳过，原来的规定会悄悄失效，下次保存还会把它抹掉。
  if (old.length) throw new Error(`${old.map(k => `${k} 现在写成 ${renamed[k]}`).join("，")}。空间里的栏目重启 omem 时会自动改好，插件带的要改插件里的文件`);
  const parsed = sectionSchema.safeParse({ ...front, body: raw.slice(m?.[0].length ?? 0).trim() || undefined });
  if (!parsed.success) throw new Error(issuesText(parsed.error));
  return sectionDefaults(id, parsed.data);
}

export function serializeSection({ id: _id, body, ...meta }: Partial<Section>) {
  const kept = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined && v !== "" && !(typeof v === "object" && !Object.keys(v).length)));
  return `---\n${YAML.stringify(kept).trim()}\n---\n\n${body?.trim() ?? ""}\n`;
}

/** 只留本栏自己的项。沿用写法的栏目读出来带着来源的正文和字段，写回文件时只留引用。 */
function localFields(section: Partial<Section>) {
  if (!section.templateFrom) return section;
  const local = { ...section };
  for (const key of writingKeys) delete local[key];
  return local;
}
/** 存进文件的样子。工具和预览给的是生效的写法，用 serializeSection。 */
export const sectionFileText = (section: Section) => serializeSection(localFields(section)).trimEnd() + "\n";

const byOrder = (a: Section, b: Section) => (a.order ?? 99) - (b.order ?? 99) || (a.id < b.id ? -1 : 1);

/** 一批栏目文件。写坏的单独列出来，不影响别的栏目。 */
export function readSectionFiles(files: { id: string; raw: string }[]): { sections: Section[]; problems: { id: string; message: string }[] } {
  const sections: Section[] = [], problems: { id: string; message: string }[] = [];
  for (const { id, raw } of files) {
    try { sections.push(parseSection(sectionId(id), raw)); }
    catch (e) { problems.push({ id, message: (e as Error).message }); }
  }
  return { sections: resolveWriting(sections.sort(byOrder), problems), problems };
}

const sectionFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".md")) : [])
  .map(file => ({ id: file.slice(0, -3), raw: readFileSync(join(dir, file), "utf8") }));

/** 一个目录下的栏目文件。 */
export const readSectionDir = (dir: string) => readSectionFiles(sectionFiles(dir));

// 连续翻页、规划和环境注入经常读取同一份提纲。只存最近一个空间的解析结果，
// 每次仍逐份比对文件名和原文。手改文件、同长度替换和删除都立即生效。
const recent = new WeakMap<App, { spaceId: string; files: ReturnType<typeof sectionFiles>; parsed: ReturnType<typeof readSectionFiles> }>();
export function readOutline(app: App, spaceId: string) {
  const files = sectionFiles(sectionsDir(app, spaceId)), last = recent.get(app);
  if (last?.spaceId === spaceId && files.length === last.files.length &&
    files.every(({ id, raw }, i) => id === last.files[i].id && raw === last.files[i].raw))
    return structuredClone(last.parsed);
  const parsed = readSectionFiles(files);
  if (files.length) recent.set(app, { spaceId, files, parsed: structuredClone(parsed) });
  else recent.delete(app);
  return parsed;
}
/** 空间的栏目，按顺序；没有提纲时是空的。 */
export const listSections = (app: App, spaceId: string) => readOutline(app, spaceId).sections;

/** 字段之外的规则：页面类型在这个空间登记过，目录写得合法。 */
export function checkedSection(spaceId: string, s: Section): Section {
  // 升级前起草、还等着人定的提议里是旧写法，照着写进去就成了读不出来的文件。
  if (Object.keys(renamed).some(k => k in s)) throw new HttpError(409, `栏目「${s.name}」是按以前的写法起草的，请重新起草`);
  if (!knownKind(spaceId, s.kind)) throw new HttpError(400, `栏目「${s.name}」的页面类型没有登记：${s.kind}`);
  if (s.fields && !fieldKinds.includes(s.kind))
    throw new HttpError(400, "字段只适用于普通知识页，专用页面按各自的模板和检查写");
  for (const c of s.contents ?? []) {
    const problem = contentProblem(c);
    if (problem) throw new HttpError(400, `栏目「${s.name}」的 contents：${problem}`);
  }
  const strange = searchProblem(s.search);
  if (strange) throw new HttpError(400, `栏目「${s.name}」的 ${strange}`);
  return { ...s, folder: checkSlug(s.folder) };
}

/** 一次只改点名的栏目。先检查整批，文件写失败时恢复原文。 */
export async function writeSections(app: App, spaceId: string, sections: Section[], userId: string, why: string, removed: string[] = []) {
  const dir = sectionsDir(app, spaceId);
  const wanted = new Set(sections.map(s => s.id));
  const next = afterChanges(listSections(app, spaceId), sections, removed).filter(s => wanted.has(s.id));
  // 提议、回放和批量导入也走文件校验，避免写进一份下次打开时读不出的提纲。
  for (const s of next) {
    const parsed = sectionSchema.safeParse(localFields(s));
    if (!parsed.success) throw new HttpError(400, `栏目 ${s.id} 无法保存：${issuesText(parsed.error)}`);
  }
  const writes = [
    ...next.map(s => ({ id: sectionId(s.id), raw: sectionFileText(checkedSection(spaceId, s)) })),
    ...removed.map(id => ({ id: sectionId(id), raw: null })),
  ];
  const ids = writes.map(s => s.id);
  if (next.length !== sections.length || new Set(ids).size !== ids.length) throw new HttpError(400, "同一栏目不能改两次");
  mkdirSync(dir, { recursive: true });
  const files = writes.map(({ id, raw }) => {
    const file = join(dir, `${id}.md`);
    return { file, id, raw, before: snapshot(file, id) };
  });
  const put = (file: string, id: string, before: Snapshot | null, next: string | null) => {
    if (next !== null) return installPage(file, id, before, next);
    requireRevision(snapshot(file, id), before?.revision);
    rmSync(file);
    return null;
  };
  const saved: (Snapshot | null)[] = [];
  try {
    for (const { file, id, raw, before } of files) saved.push(put(file, id, before, raw));
  } catch (e) {
    for (const [i, after] of saved.entries()) {
      const { file, id, before } = files[i];
      if (snapshot(file, id)?.revision === after?.revision) put(file, id, after, before?.text ?? null);
    }
    throw e;
  }
  await settle(app, spaceId, userId, why, ids);
}

async function settle(app: App, spaceId: string, userId: string, why: string, ids: string[]) {
  commitLibrary(app.libraryDir, `${userId}: ${spaceId} 的目录提纲：${why}`, ids.map(id => `${spaceId}/sections/${id}.md`));
  await audit(app, userId, "wiki.outline", spaceId, { sections: ids, why });
  // 首次给旧空间装提纲也需要一次按用途检查，新库的样张仍照常等确认。
  await setKv(app.db, "wiki-organized:" + spaceId, JSON.stringify({ id: "", outline: "", seen: [] }), false);
  await app.emit({ type: "changed", entity: "space", id: spaceId });
}

// ---- 目录改名 ---------------------------------------------------------------------------------

type Moves = { from: string; to: string }[];
const dirOf = (slug: string) => slug.slice(0, Math.max(0, slug.lastIndexOf("/")));
const inside = (slug: string, folder: string) => slug.startsWith(`${folder}/`);

/** 这些页面一起搬到了哪个目录：跟着走的子目录算在它上面那一层。分到几个目录，或者搬到了顶层，是空的。 */
function commonFolder(folder: string, moves: Moves) {
  const [base = ""] = moves.map(m => {
    const to = dirOf(m.to), sub = dirOf(m.from.slice(folder.length + 1));
    return sub && to.endsWith(`/${sub}`) ? to.slice(0, -sub.length - 1) : to;
  }).sort((a, b) => a.length - b.length);
  return base && moves.every(m => inside(m.to, base)) ? base : "";
}

/**
 * 移动页面时要跟着改目录的栏目：目录下的页面全部搬到了同一个新目录。`text` 是改好的栏目文件，
 * 由 movePages 和页面一起写、一起提交。`stay` 是这次不动的页面，`renamed` 是整个移动的目录。
 */
export async function sectionsToFollow(app: App, spaceId: string, moves: Moves, stay: Iterable<string>, renamed: string[], fixed = false) {
  const staying = [...stay], now = new Map(moves.map(m => [m.from, m.to]));
  const aliases = await all<{ alias: string; slug: string }>(app.db, "select alias, slug from page_aliases where space_id = ?", spaceId);
  return seqFlatMap(listSections(app, spaceId), async s => {
    const from = s.folder.replace(/^\/+|\/+$/g, ""), leaving = moves.filter(m => inside(m.from, from));
    let to = from;
    // 按提纲归栏时目录不变。普通移动搬空目录、且前几批没有搬散时，栏目才跟着改。
    if (!fixed && leaving.length && !staying.some(slug => inside(slug, from)) && !moves.some(m => inside(m.to, from))) {
      const folder = commonFolder(from, leaving);
      if (folder && (renamed.some(dir => dir === from || inside(from, dir)) ||
        !aliases.some(a => inside(a.alias, from) && !inside(now.get(a.slug) ?? a.slug, folder)))) to = folder;
    }
    const samplePath = s.sample?.replace(/\.md$/, "");
    const source = samplePath && !now.has(samplePath) && !staying.includes(samplePath)
      ? aliases.find(a => a.alias === samplePath)?.slug : samplePath;
    const sample = source && now.has(source) ? now.get(source) : s.sample;
    if (to === from && sample === s.sample) return [];
    const parsed = sectionSchema.safeParse({ ...localFields(s), folder: to, sample });
    if (!parsed.success) throw new HttpError(400, `没有移动：栏目「${s.name}」的目录或样张改动不合法，${issuesText(parsed.error)}`);
    const file = join(sectionsDir(app, spaceId), `${s.id}.md`), before = snapshot(file, file);
    if (!before || sectionFileText(parseSection(s.id, before.text)) !== sectionFileText(s)) throw new HttpError(409, "目录提纲已变化，请重新查看");
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(before.text);
    if (!front) throw new HttpError(409, "栏目文件缺少头部，请先修复");
    const doc = YAML.parseDocument(front[1]);
    if (to !== from) doc.set("folder", to);
    if (sample !== s.sample) doc.set("sample", sample);
    return [{ id: s.id, name: s.name, from, to, file, before, text: `---\n${doc.toString()}---${before.text.slice(front[0].length)}` }];
  });
}

/** 新增或改一个栏目：只改给了的字段。 */
export const sectionBase = (s?: Section) => s ? sha256(JSON.stringify([s.id, serializeSection(s)])) : null;

/** 起草和采纳之间任何栏目改变，都要重看。 */
export function editableOutline(app: App, spaceId: string, expected?: string) {
  const { sections, problems } = readOutline(app, spaceId);
  if (problems.length) throw new HttpError(409, "先修好无法读取的栏目文件，再调整提纲");
  const base = sha256(JSON.stringify(sections.map(sectionBase)));
  if (expected !== undefined && expected !== base) throw new HttpError(409, "目录提纲已经变化，请重新查看后再起草");
  return { sections, base };
}

/** 批量调整时先按本栏自己的字段合并，最后统一解析（来源可以在后面新增）。 */
export function patchSection(app: App, spaceId: string, id: string, patch: SectionPatch, all: Section[]) {
  const before = all.find(s => s.id === id);
  const ref = patch.templateFrom === undefined ? before?.templateFrom : patch.templateFrom;
  if (ref && writingKeys.some(key => patch[key] !== undefined))
    throw new HttpError(400, "此栏沿用其他栏目的文章写法。请改来源栏目，或先解除引用再单独调整。");
  if (patch.templateBase !== undefined && (!ref || sectionBase(all.find(s => s.id === ref)) !== patch.templateBase))
    throw new HttpError(409, "写法来源已变化，请重读来源栏目");
  const merged = { order: Math.max(0, ...all.map(s => s.order ?? 0)) + 1, ...before, ...patch };
  const parsed = sectionSchema.safeParse(localFields(Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== null))));
  if (!parsed.success) throw new HttpError(400, `栏目没有保存：${issuesText(parsed.error)}`);
  const next = sectionDefaults(sectionId(id), parsed.data);
  if (next.sample && next.sample !== before?.sample && !pageExists(app, spaceId, next.sample)) throw new HttpError(400, `样张页面不存在：${next.sample}`);
  return { before, next };
}

export function planSection(app: App, spaceId: string, id: string, patch: SectionPatch) {
  const { sections: all, problems } = readOutline(app, spaceId);
  const problem = problems.find(p => p.id === id);
  if (problem) throw new HttpError(409, `栏目 ${id} 无法读取，请先修复文件：${problem.message}`);
  const { before, next: local } = patchSection(app, spaceId, id, patch, all);
  const resolved = afterChanges(all, [local]);
  const next = checkedSection(spaceId, resolved.find(s => s.id === id)!);
  const affected = changedFollowers(all, resolved, new Set([id]));
  return { before, next, affected, templateBase: next.templateFrom ? sectionBase(all.find(s => s.id === next.templateFrom)) : null };
}

export async function saveSection(app: App, spaceId: string, id: string, patch: SectionPatch, userId: string, base?: string | null): Promise<Section> {
  const { before, next } = planSection(app, spaceId, id, patch);
  const rules = [patch.templateFrom, patch.fields, patch.contents, patch.search].some(v => v !== undefined);
  if ((base !== undefined || before && rules) && base !== sectionBase(before))
    throw new HttpError(409, "栏目已经变化或还没有核对修订。先看最新栏目，确认差异后再改。");
  await writeSections(app, spaceId, [next], userId, `${before ? "改" : "加"}栏目 ${id}`);
  return next;
}

function sectionId(id: string) {
  const parsed = sectionIdSchema.safeParse(id);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0].message);
  return parsed.data;
}

/** 删掉的栏目，页面还在原处。文件写坏的栏目也能删。 */
export async function deleteSection(app: App, spaceId: string, id: string, userId: string) {
  const file = join(sectionsDir(app, spaceId), `${sectionId(id)}.md`);
  if (!existsSync(file)) throw new HttpError(404, `没有栏目 ${id}`);
  const used = listSections(app, spaceId).find(s => s.templateFrom === id);
  if (used) throw new HttpError(409, `「${used.name}」（${used.folder}）仍在沿用这个栏目的写法，请先解除引用或更换来源`);
  rmSync(file);
  await settle(app, spaceId, userId, `删栏目 ${id}`, [id]);
}

export async function orderSections(app: App, spaceId: string, ids: string[], userId: string) {
  const all = new Map(listSections(app, spaceId).map(s => [s.id, s]));
  if (ids.length !== all.size || new Set(ids).size !== ids.length || ids.some(id => !all.has(id)))
    throw new HttpError(400, `排序要列出现有的全部栏目，各一次：${[...all.keys()].join("、")}`);
  await writeSections(app, spaceId, ids.map((id, i) => ({ ...all.get(id)!, order: i + 1 })), userId, "调整顺序");
  return listSections(app, spaceId);
}

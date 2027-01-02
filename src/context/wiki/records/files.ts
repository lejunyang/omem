import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, inTx, one, onTxEnd, run } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { HttpError, now, sha256 } from "../../../core/util.ts";
import { DEF_DIR, isDefinitionPath } from "../../metrics/definitions.ts";
import { safeSpace } from "../../shared/addresses/address.ts";
import { installPage, pageConflict, requireRevision, snapshot, type Snapshot } from "../pages/revision.ts";

type Location = { space: string; uri: string };
/** 口径的正文按 Wiki 地址保存在 <空间>/definitions/。原有来源编号仅作索引、版本和引用身份。hash、index 是写下时文件和索引各自的指纹。 */
export type Binding = Location & { hash: string; index: string };
const inconsistent = () => new HttpError(409, "口径的 Wiki 文件和上次发布版本不一致，请核对本地修改再同步。");
const invalid = () => new HttpError(400, "口径文件路径无效，请检查目录、文件名和符号链接。");

export function definitionLocation({ space, uri }: Location) {
  if (!safeSpace(space) || !uri.startsWith("work/" + DEF_DIR + "/")) throw invalid();
  const names = uri.slice(6 + DEF_DIR.length).split("/");
  if (names.some(n => !n || n === "." || n === ".." || /[\\\x00-\x1f\x7f]/.test(n) || /^\.git$/i.test(n))) throw invalid();
  // 极早的条目可能没有扩展名。不能和已有的同名 .md 共用一个文件。
  if (!names.at(-1)!.endsWith(".md")) names[names.length - 1] += "~" + sha256(uri).slice(0, 12) + ".md";
  if (names.some(n => Buffer.byteLength(n) > 255)) throw invalid();
  return [space, "definitions", ...names].join("/");
}

/** 检查每一级目录。预检只读，安装时才建目录。 */
export function definitionFile(app: App, location: Location, create = false) {
  const names = definitionLocation(location).split("/"), name = names.pop()!;
  let dir = realpathSync(app.libraryDir);
  for (const segment of names) {
    dir = join(dir, segment);
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw invalid();
  }
  const file = join(dir, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw invalid();
  return file;
}

export async function definitionBinding(app: App, id: string): Promise<Binding & { at: string } | null> {
  const row = await one<{ space_id: string; uri: string; file_hash: string; index_hash: string; updated_at: string }>(app.db,
    "select space_id,uri,file_hash,index_hash,updated_at from definition_files where source_id=?", id);
  return row ? { space: row.space_id, uri: row.uri, hash: row.file_hash, index: row.index_hash, at: row.updated_at } : null;
}

export type DefinitionRow = Location & { id: string; text: string; hash: string; visibility: string; updatedAt: string; deleted: boolean;
  bound: Binding & { at: string } | null };

/** 每份口径和它的归属。归属还在而材料已删的也列出，没有归属的是旧稿，或者归属丢了。 */
export async function definitionRows(app: App): Promise<DefinitionRow[]> {
  return (await all<Record<"id" | "space_id" | "uri" | "text" | "hash" | "visibility" | "updated_at" | "file_hash" | "index_hash" | "bound_at", string>
    & { deleted_at: string | null; home: string | null; home_uri: string }>(app.db, `select s.id,s.space_id,s.uri,s.text,s.hash,s.visibility,s.updated_at,s.deleted_at,
      b.space_id as home,b.uri as home_uri,b.file_hash,b.index_hash,b.updated_at as bound_at
      from (select source_id as id from definition_files union select id from sources where kind='work' and deleted_at is null and uri like ?) d
      join sources s on s.id=d.id left join definition_files b on b.source_id=s.id`, `work/${DEF_DIR}/%`)).map(r => ({
    id: r.id, space: r.space_id, uri: r.uri, text: r.text, hash: r.hash, visibility: r.visibility, updatedAt: r.updated_at, deleted: !!r.deleted_at,
    bound: r.home === null ? null : { space: r.home, uri: r.home_uri, hash: r.file_hash, index: r.index_hash, at: r.bound_at },
  }));
}

/** at 供设备拉取比较哪边的记录较新。只是重新核对、没有改正文时沿用原来的时间。 */
export async function bindDefinition(app: App, id: string, { space, uri, hash, index }: Binding, at = now()) {
  await unbindDefinition(app, id);
  await run(app.db, "insert into definition_files(source_id,space_id,uri,file_hash,index_hash,updated_at) values(?,?,?,?,?,?)", id, space, uri, hash, index, at);
}
export const unbindDefinition = (app: App, id: string) => run(app.db, "delete from definition_files where source_id=?", id);

export function definitionSnapshot(app: App, id: string, loc: Location) {
  return snapshot(definitionFile(app, loc), id);
}
/** 一份的路径不合规，或者那里不是普通文件，不能拦住整次合并和拉取。读不出来给 undefined，留给 omem wiki definitions 列出。 */
export function readableDefinition(app: App, id: string, loc: Location) {
  try { return definitionSnapshot(app, id, loc); } catch { return undefined; }
}

export function definitionMatches(binding: Binding, loc: Location & { index: string }, file: Snapshot | null) {
  return binding.space === loc.space && binding.uri === loc.uri && binding.index === loc.index &&
    !!file && binding.hash === sha256(file.text);
}

/** 只提交本次触及的文件。回滚时如又有人改过，保留他的改动。 */
export type Files = Map<string, string | null>;
export function commitDefinitions(app: App, files: Files) {
  const paths: string[] = [];
  for (const [file, text] of files) {
    if ((snapshot(file, file)?.text ?? null) === text) paths.push(relative(realpathSync(app.libraryDir), file));
  }
  if (!paths.length) return null;
  return commitLibrary(app.libraryDir, "wiki: 更新数据口径", paths);
}

/** 只在事务里改文件，回滚时放回原样。 */
export function replaceDefinition(app: App, id: string, loc: Location, before: Snapshot | null, after: string | null, batch?: Files) {
  if (!inTx(app.db)) throw new Error("写 Wiki 口径文件需要事务");
  const file = definitionFile(app, loc, after !== null);
  requireRevision(snapshot(file, id), before?.revision);
  if (after === null) unlinkSync(file);
  else installPage(file, id, before, after);
  const files: Files = batch ?? new Map();
  files.set(file, after);
  onTxEnd(app.db, {
    rollback() {
      const current = definitionSnapshot(app, id, loc);
      if ((current?.text ?? null) !== after) throw pageConflict();
      if (before) installPage(file, id, current, before.text);
      else if (current) unlinkSync(file);
    },
    committed: batch ? undefined : () => { commitDefinitions(app, files); },
  });
}

export async function storeDefinition(app: App, data: Location & {
  id: string; priorHash?: string; index: string; text: string; diskBase?: string;
}, batch?: Files) {
  const { id, space, uri, text, index, priorHash } = data;
  if (!isDefinitionPath(uri)) throw invalid();
  const prior = await definitionBinding(app, id);
  const before = definitionSnapshot(app, id, data);
  if (data.diskBase !== undefined) {
    requireRevision(before, data.diskBase);
    if (!prior || prior.space !== space || prior.uri !== uri || prior.index !== priorHash) throw inconsistent();
  } else if (prior ? !definitionMatches(prior, { space, uri, index: priorHash ?? "" }, before) : !!before) {
    throw inconsistent();
  }
  if (before?.text !== text) replaceDefinition(app, id, data, before, text, batch);
  await bindDefinition(app, id, { space, uri, hash: sha256(text), index });
}

/** 删除和移动只处理有归属记录的正文。未纳入 Wiki 的旧材料没有文件。 */
export async function removeDefinition(app: App, id: string) {
  const loc = await definitionBinding(app, id);
  if (!loc) return;
  const file = definitionSnapshot(app, id, loc);
  if (file && sha256(file.text) !== loc.hash) throw inconsistent();
  if (file) replaceDefinition(app, id, loc, file, null);
  await unbindDefinition(app, id);
}

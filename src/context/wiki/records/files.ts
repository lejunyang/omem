import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import type { App } from "../../../core/app.ts";
import { inTx, one, onTxEnd, run, setKv } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { DEF_DIR, isDefinitionPath } from "../../metrics/definitions.ts";
import { safeSpace } from "../../shared/addresses/address.ts";
import { installPage, pageConflict, requireRevision, snapshot, type Snapshot } from "../pages/revision.ts";
import { bindingKey as key } from "./indexed.ts";

/** 口径的正文按 Wiki 地址保存在 <空间>/definitions/。原有来源编号仅作索引、版本和引用身份。 */
type Binding = { space: string; uri: string; hash: string; index: string };
type Location = { space: string; uri: string };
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
function disk(app: App, location: Location, create = false) {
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

export async function definitionBinding(app: App, id: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(id));
  return row ? JSON.parse(row.value) as Binding : null;
}

export function definitionSnapshot(app: App, id: string, loc: Location) {
  return snapshot(disk(app, loc), id);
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

function replace(app: App, id: string, loc: Location, before: Snapshot | null, after: string | null, batch?: Files) {
  if (!inTx(app.db)) throw new Error("写 Wiki 口径文件需要事务");
  const file = disk(app, loc, after !== null);
  requireRevision(snapshot(file, id), before?.revision);
  if (after === null) unlinkSync(file);
  else installPage(file, id, before, after);
  const files: Files = batch ?? new Map();
  files.set(file, after);
  onTxEnd(app.db, {
    rollback() {
      const current = snapshot(disk(app, loc), id);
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
  if (before?.text !== text) replace(app, id, data, before, text, batch);
  const next: Binding = { space, uri, hash: sha256(text), index };
  await setKv(app.db, key(id), JSON.stringify(next));
}

/** 删除和移动只处理有归属记录的正文。未纳入 Wiki 的旧材料没有文件。 */
export async function removeDefinition(app: App, id: string) {
  const loc = await definitionBinding(app, id);
  if (!loc) return;
  const file = definitionSnapshot(app, id, loc);
  if (file && sha256(file.text) !== loc.hash) throw inconsistent();
  if (file) replace(app, id, loc, file, null);
  await run(app.db, "delete from kv where key=?", key(id));
}

import { existsSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import YAML from "yaml";
import type { App } from "../../../core/app.ts";
import { onTxEnd } from "../../../core/db.ts";
import { commitLibrary, git } from "../../../core/git.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { installPage, pageConflict, requireRevision, snapshot, type Snapshot } from "./revision.ts";
import { pageFile, parsePage, serializePage, type PageMeta } from "./storage.ts";

// 检查每一层，避免手写的目录链接把操作带到别处。
function safePath(app: App, file: string) {
  const path = relative(app.libraryDir, file).split(sep);
  let parent = app.libraryDir;
  for (const part of path) {
    parent = join(parent, part);
    if (part === ".." || lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw pageConflict();
  }
}

export function checkedPage(app: App, space: string, slug: string, hash: string) {
  const file = pageFile(app, space, slug);
  safePath(app, file);
  const before = snapshot(file, file);
  if (!before) throw pageConflict();
  const { meta, body } = parsePage(before.text);
  if (sha256(serializePage(meta, body)) !== hash) throw pageConflict();
  return { file, before, meta, body };
}

/** 原文保留手工空行、缩进和文件头注释。只有重算页链时才替换正文。 */
export function moveText(page: ReturnType<typeof checkedPage>, meta: PageMeta, body: string) {
  const raw = page.before.text;
  const front = /^---\r?\n([\s\S]*?)\r?\n(?=---\r?\n?)/.exec(raw);
  const text = raw.slice(0, raw.length - page.body.length) + body;
  if (meta.section === page.meta.section && meta.aliases === page.meta.aliases && meta.kind === page.meta.kind) return text;
  if (!front) return serializePage(meta, "").trimEnd() + "\n\n" + text;
  const doc = YAML.parseDocument(front[1]);
  if (doc.errors.length || !YAML.isMap(doc.contents)) throw new HttpError(409, "页面头部格式有误，请先修复");
  if (meta.kind !== page.meta.kind) {
    doc.set("kind", meta.kind);
    doc.delete("mappingRevision");
  }
  if (meta.section !== page.meta.section) {
    doc.set("section", meta.section);
    doc.delete("mappingRevision");
  }
  if (meta.aliases !== page.meta.aliases) {
    if (meta.aliases?.length) doc.set("aliases", meta.aliases);
    else doc.delete("aliases");
  }
  return "---\n" + doc.toString() + text.slice(front[0].length);
}

export type Change = { file: string; before: Snapshot | null; text: string | null; root: string };
function prune(file: string, root: string) {
  for (let dir = dirname(file); dir.startsWith(root + sep); dir = dirname(dir)) {
    try { rmdirSync(dir); } catch { return; }
  }
}

/** 先备齐整批文件，再同步安装。每个物理路径只写一次，交换路径也不例外。 */
export function installMoves(app: App, changes: Change[], message: string) {
  const written = new Map<string, Snapshot | null>();
  for (const { file, before, text, root } of changes) {
    safePath(app, file);
    requireRevision(snapshot(file, file), before?.revision);
    if (before?.text === text) continue;
    const created = text === null ? undefined : mkdirSync(dirname(file), { recursive: true });
    if (text === null) unlinkSync(file);
    const after = text === null ? null : installPage(file, file, before, text);
    written.set(file, after);
    onTxEnd(app.db, { rollback() {
      safePath(app, file);
      const current = snapshot(file, file);
      if ((current?.text ?? null) !== text) throw pageConflict();
      if (before) installPage(file, file, current, before.text);
      else if (current) {
        unlinkSync(file);
        // 回滚顺序与写入相反。旧目录即使暂时为空，也可能还要放回前一批的文件。
        if (created) prune(file, created.startsWith(root + sep) ? dirname(created) : root);
      }
    } });
  }
  onTxEnd(app.db, { rollback() {}, committed() {
    const paths: string[] = [], deleted: string[] = [];
    for (const { file, root } of changes) {
      if (!written.has(file)) continue;
      safePath(app, file);
      const current = snapshot(file, file);
      if (current?.revision !== written.get(file)?.revision) continue;
      const path = relative(app.libraryDir, file).split(sep).join("/");
      if (current) paths.push(path);
      else { deleted.push(path); prune(file, root); }
    }
    // 删除的原页可能从没进过 Git。不存在的 pathspec 会让 Git 拒绝提交整批。
    if (deleted.length && existsSync(join(app.libraryDir, ".git"))) {
      const tracked = git(app.libraryDir, ["ls-files", "-z", "--", ...deleted.map(p => ":(literal)" + p)]);
      paths.push(...tracked.stdout.split("\0").filter(Boolean));
    }
    if (paths.length) commitLibrary(app.libraryDir, message, paths);
  } });
  return () => {
    for (const [file, after] of written) requireRevision(snapshot(file, file), after?.revision);
  };
}

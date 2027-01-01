import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { App } from "../../core/app.ts";
import { all, run } from "../../core/db.ts";
import { spaceDir } from "../../core/spaces.ts";
import { now, sha256 } from "../../core/util.ts";
import { hashOf, passageOf, quoteOf } from "../../context/sources/links/anchor.ts";
import { reindexSource } from "../../context/sources/store.ts";
import { evidenceText } from "../../context/wiki/pages/links.ts";
import { sameDefinition } from "../../context/wiki/records/definitions.ts";
import { bindDefinition, definitionFile, definitionLocation, definitionRows, readableDefinition, unbindDefinition, type DefinitionRow } from "../../context/wiki/records/files.ts";
import type { fileChanges } from "../../context/wiki/store.ts";
import type { Pair } from "./rows.ts";

/** 索引里只有链接地址变了，行号和说法都没变：引用这份口径的页面不算依据有变化。 */
async function readdress(app: App, { id, text: was, hash: old }: DefinitionRow, text: string, hash: string) {
  await run(app.db, "update sources set text=?,hash=?,updated_at=? where id=?", text, hash, now(), id);
  await reindexSource(app, id);
  await run(app.db, "update page_cites set hash=? where source_id=? and hash=?", hash, id, old);
  await run(app.db, "update work_products set source_hash=? where source_id=? and source_hash=?", hash, id, old);
  for (const a of await all<{ holder: string; line_start: number; line_end: number; cur_start: number; cur_end: number; quote_hash: string }>(app.db,
    "select holder,line_start,line_end,cur_start,cur_end,quote_hash from cite_anchors where source_id=? and cur_start is not null", id)) {
    const before = passageOf(was, a.cur_start, a.cur_end), passage = passageOf(text, a.cur_start, a.cur_end);
    if (passage === before || hashOf(before) !== a.quote_hash) continue;
    await run(app.db, "update cite_anchors set quote=?,quote_hash=? where holder=? and source_id=? and line_start=? and line_end=?",
      quoteOf(passage), hashOf(passage), a.holder, id, a.line_start, a.line_end);
  }
}

/** 位置上已有别的文件时不覆盖，在名字里写上它来自哪个空间。 */
function beside(file: string, space: string) {
  for (let n = 1; ; n++) {
    const name = file.replace(/(\.md)?$/, `.${space}${n > 1 ? "-" + n : ""}$1`);
    if (!existsSync(name)) return name;
  }
}

/**
 * 材料和页面迁完以后，口径的文件、归属和正文里的地址跟着到新空间，别的空间引用这里的地址也一起改。
 * 手改过还没同步的文件照样带走，归属仍记着上次发布的那版，等人核对。
 */
export async function moveDefinitions(app: App, { from, into }: Pair, files: ReturnType<typeof fileChanges>, rewrite: (body: string) => Promise<string>) {
  const move = (file: string, to: string) => {
    for (const path of [file, to]) files.before(path);
    mkdirSync(dirname(to), { recursive: true });
    renameSync(file, to);
  };
  const write = (file: string, text: string) => { files.before(file); writeFileSync(file, text); };
  const drop = (file: string) => { files.before(file); rmSync(file); };
  const place = (uri: string, text: string) => {
    drop(definitionFile(app, { space: from, uri }));
    const to = definitionFile(app, { space: into, uri }, true);
    if (existsSync(to)) move(to, beside(to, into));
    write(to, text);
  };
  const loose = new Set<string>();
  for (const r of await definitionRows(app)) {
    const { bound } = r, moving = bound?.space === from;
    if (r.deleted && !moving) continue;
    // 归属早就对不上材料的，留给 omem wiki definitions 按内容核对。
    if (bound && !r.deleted && (bound.uri !== r.uri || r.space !== (moving ? into : bound.space))) continue;
    // 没有归属的，文件可能一直在原空间，内容对得上就一起带走。
    const file = bound || r.space === into ? readableDefinition(app, r.id, bound ?? { space: from, uri: r.uri }) : null;
    const synced = !!file && (bound ? sha256(file.text) === bound.hash
      : readableDefinition(app, r.id, r) === null && await sameDefinition(app, file.text, r.text));
    if (r.deleted) {
      // 目标空间已有同一份，材料合并留了那份。这份的正文留在墓碑里，没同步的手改并进去，别处没有它。
      if (file && !synced) {
        const text = await evidenceText(app, file.text);
        await run(app.db, "update sources set text=?,hash=? where id=?", text, sha256(text), r.id);
      }
      if (file) drop(definitionFile(app, bound!));
      await unbindDefinition(app, r.id);
      continue;
    }
    const text = await rewrite(r.text), hash = sha256(text), body = file && await rewrite(file.text);
    if (text !== r.text) await readdress(app, r, text, hash);
    if (!bound && !synced) {
      if (r.space === into && file !== undefined) loose.add(definitionLocation(r));
      continue;
    }
    if (file && (moving || !bound)) place(r.uri, body!);
    else if (file && body !== file.text) write(definitionFile(app, r), body!);
    else if (!moving && text === r.text) continue;
    await bindDefinition(app, r.id, { space: r.space, uri: r.uri, hash: synced ? sha256(body!) : bound!.hash,
      index: bound && bound.index !== r.hash ? bound.index : hash });
  }
  // 剩下的文件没有归属，原样带走。新位置有文件，或者那里的口径还没有文件时，放在旁边。
  const root = join(spaceDir(app, from), "definitions");
  for (const entry of existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }) : []) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = [into, "definitions", relative(root, file).replaceAll("\\", "/")].join("/"), to = join(app.libraryDir, path);
    move(file, existsSync(to) || loose.has(path) ? beside(to, from) : to);
  }
}

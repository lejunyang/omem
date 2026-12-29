import { open } from "node:fs/promises";
import { stagedFiles, type StagedFiles } from "../assets/store.ts";
import type { Checkpoints } from "./resume.ts";
import { OID, type Inventory } from "../assets/delta.ts";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { RECORD, unseal } from "./blocks.ts";
import type { PullManifest } from "../pull-repos.ts";
import { importDatabase, type ReceivedDatabase } from "../pull-snapshot.ts";
import type { Contents } from "./produce.ts";
import { libraryMetadata, portableLink } from "./file-paths.ts";
import { records } from "./records.ts";

const indexed = z.object({ mode: z.number().int().min(0).max(0o777), size: z.number().int().positive(),
  id: z.string().regex(OID), sum: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

const manifest = z.object({
  version: z.literal(1), home: z.string(), takenAt: z.string().datetime(), since: z.string().datetime().nullable(), own: z.boolean(),
  parts: z.array(z.string()), repositories: z.array(z.object({
    key: z.string().regex(/^\d+$/), root: z.string(), target: z.string().nullable(), space: z.string().nullable(),
    parent: z.string().regex(/^\d+$/).nullable().optional(), subpath: z.string().nullable().optional(),
    origin: z.string().nullable(), branch: z.string().nullable(), head: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
    revision: z.string().regex(/^[a-f0-9]{20}$/),
  })),
});

function target(name: unknown, allowed: Set<string>) {
  if (typeof name !== "string" || /[\\:\0]/.test(name)) throw new Error("快照文件名不合法");
  const parts = name.split("/");
  if (!allowed.has(parts[0] === "files" ? name : parts[0]) || parts.some(p => p === "." || p === ".." || !p || /[. ]$/.test(p)))
    throw new Error("快照文件超出本轮选择的范围");
  if (parts[0] === "attachment-list" && parts.length !== 1) throw new Error("附件清单路径不合法");
  if (!libraryMetadata(name)) throw new Error("快照不能包含本机专用的 Git 文件");
  if (parts[0] === "repositories" && parts.some(p => p.toLowerCase() === ".git")) throw new Error("仓库快照不能包含 .git 目录");
  if (parts[0] === "library-history" && !/^library-history\/(info|index|refs|rewritings|commits|objects\.pack)$/.test(name))
    throw new Error("知识库历史文件不合法");
  return name;
}

/** The decryptor consumes each piece before requesting another. Reuse the
 * read buffer on both passes and handle short reads anywhere in a record. */
async function* ciphertext(file: string) {
  const input = await open(file, "r");
  try {
    const block = Buffer.allocUnsafe(RECORD);
    for (;;) {
      const { bytesRead } = await input.read(block, 0, block.length, null);
      if (!bytesRead) return;
      yield block.subarray(0, bytesRead);
    }
  } finally { await input.close(); }
}

/** No SQL or file operations until even the final tag has been verified. Then authenticate
 * again while reading into the import area, so a cache change cannot substitute new data. */
export type ReadContext = { assets?: StagedFiles; inventory?: Inventory; checkpoints?: Checkpoints };
export async function readSnapshot(file: string, id: string, key: Buffer, dir: string, contents: Contents, ctx: ReadContext = {}) {
  for await (const block of unseal(ciphertext(file), id, key)) block.fill(0);
  const opts = "selection" in contents ? contents.selection : null;
  const allowed = new Set<string>();
  if ("files" in contents) for (const name of contents.files) allowed.add("files/" + name);
  const incremental = "selection" in contents && !!contents.offer;
  if (incremental && opts?.parts.includes("files")) allowed.add("attachment-list");
  if (opts && !opts.preview && opts.parts.includes("library")) {
    allowed.add("library");
    if (incremental) allowed.add("library-history");
  }
  if (opts && !opts.preview && opts.parts.includes("runs")) allowed.add("runs");
  if (opts && !opts.preview && (opts.parts.includes("repos") || opts.parts.includes("runs"))) allowed.add("repositories");
  if (opts?.own && !opts.preview) allowed.add("evals");
  let db: ReceivedDatabase | undefined, assets = ctx.assets;
  let summary: PullManifest | undefined;
  try {
    await pipeline(unseal(ciphertext(file), id, key), createGunzip(), async input => {
      const stream = records(input);
      const first = await stream.next();
      if (first.done || !Array.isArray(first.value) || first.value[0] !== (opts ? "database" : "attachments"))
        throw new Error("收到的快照种类不符");
      if (opts) {
        db = await importDatabase(stream, first.value[1] as number, opts, dir);
        assets = await stagedFiles(db.db);
      }
      let writer: ReturnType<StagedFiles["writer"]> | undefined;
      let ended = false;
      for await (const item of stream) {
        if (ended) throw new Error("快照结束后还有数据");
        if (Buffer.isBuffer(item)) {
          if (!writer || !assets) throw new Error("快照缺少文件头");
          await writer.append(item);
          assets.stats.received += item.length;
          continue;
        }
        const [kind, name, data] = item;
        if (writer) {
          if (kind === "reuse" && incremental && ctx.inventory && assets && typeof name === "string" && typeof data === "number") {
            await writer.append(await ctx.inventory.read(name, data));
            assets.stats.reused += data;
            assets.stats.blocks++;
            continue;
          }
          if (kind !== "end-file") throw new Error("快照文件不完整");
          await writer.finish();
          writer = undefined;
        } else if (kind === "end") {
          ended = true;
        } else if (kind === "library-git" && !incremental && allowed.has("library") && !summary && (name === "sha1" || name === "sha256") && assets) {
          const config = assets.writer("library/.git/config", 0o600);
          await config.append(Buffer.from(name === "sha256" ? "[core]\nrepositoryformatversion = 1\n[extensions]\nobjectFormat = sha256\n" : "[core]\nrepositoryformatversion = 0\n"));
          await config.finish();
        } else if (kind === "manifest" && opts && !summary) {
          const m = manifest.parse(name);
          if (JSON.stringify(m.parts) !== JSON.stringify(opts.parts) || m.own !== !!opts.own || m.since !== (opts.strip && opts.since || null)
            || (m.repositories.length && !allowed.has("repositories"))) throw new Error("快照清单与本次请求不符");
          summary = m;
        } else {
          const to = target(name, allowed);
          if (summary) throw new Error("快照清单后不能再添加文件");
          if (!opts && kind !== "file") throw new Error("附件只能是普通文件");
          if (!assets) throw new Error("缺少加密文件导入区");
          if (incremental && to.split("/").some(p => p.toLowerCase() === ".git")) throw new Error("同步文件不能写入 Git 管理目录");
          if (kind === "file" && typeof data === "number" && Number.isSafeInteger(data)) writer = assets.writer(to, data);
          else if (kind === "indexed" && incremental && (/^repositories\/\d+\/tree\//.test(to)
            || to.startsWith("library/") && !to.endsWith(".md") && await assets.get("library-history/info"))) {
            const { id, sum, size, mode } = indexed.parse(data);
            await assets.put({ name: to, kind, mode, size, link: id, digest: sum, content: null });
            assets.stats.indexed += size;
          } else if (kind === "dir" || kind === "link" && typeof data === "string" && portableLink(to, data))
            await assets.put({ name: to, kind, mode: 0, link: kind === "link" ? String(data) : null, size: 0, digest: "", content: null });
          else throw new Error("快照文件类型不合法");
        }
      }
      if (writer || !ended || opts && !summary) throw new Error("快照不完整");
    });
    if (db && summary && assets) return { ...db, manifest: summary, assets, inventory: ctx.inventory };
    if (opts) throw new Error("快照缺少数据库或清单");
  } catch (e) {
    db?.db.close();
    throw e;
  }
}

import { closeSync, lstatSync, mkdirSync, openSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { RECORD, unseal } from "./blocks.ts";
import type { PullManifest } from "../pull-repos.ts";
import { importDatabase, type ReceivedDatabase } from "../pull-snapshot.ts";
import type { Contents } from "./produce.ts";
import { libraryMetadata, portableLink } from "./file-paths.ts";
import { records } from "./records.ts";

const manifest = z.object({
  version: z.literal(1), home: z.string(), takenAt: z.string().datetime(), since: z.string().datetime().nullable(), own: z.boolean(),
  parts: z.array(z.string()), repositories: z.array(z.object({
    key: z.string().regex(/^\d+$/), root: z.string(), target: z.string().nullable(), space: z.string().nullable(),
    parent: z.string().regex(/^\d+$/).nullable().optional(), subpath: z.string().nullable().optional(),
    origin: z.string().nullable(), branch: z.string().nullable(), head: z.string().regex(/^[a-f0-9]{40,64}$/).nullable(),
    revision: z.string().regex(/^[a-f0-9]{20}$/),
  })),
});

function target(dir: string, name: unknown, allowed: Set<string>) {
  if (typeof name !== "string" || /[\\:\0]/.test(name)) throw new Error("快照文件名不合法");
  const parts = name.split("/");
  if (!allowed.has(parts[0] === "files" ? name : parts[0]) || parts.some(p => p === "." || p === ".." || !p || /[. ]$/.test(p)))
    throw new Error("快照文件超出本轮选择的范围");
  if (!libraryMetadata(name)) throw new Error("快照不能包含本机专用的 Git 文件");
  if (parts[0] === "repositories" && parts.some(p => p.toLowerCase() === ".git")) throw new Error("仓库快照不能包含 .git 目录");
  return join(dir, name);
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
export async function readSnapshot(file: string, id: string, key: Buffer, dir: string, contents: Contents) {
  for await (const block of unseal(ciphertext(file), id, key)) block.fill(0);
  const opts = "selection" in contents ? contents.selection : null;
  const allowed = new Set<string>();
  if ("files" in contents) for (const name of contents.files) allowed.add("files/" + name);
  if (opts && !opts.preview && opts.parts.includes("library")) allowed.add("library");
  if (opts && !opts.preview && opts.parts.includes("runs")) allowed.add("runs");
  if (opts && !opts.preview && (opts.parts.includes("repos") || opts.parts.includes("runs"))) allowed.add("repositories");
  if (opts?.own && !opts.preview) allowed.add("evals");
  let db: ReceivedDatabase | undefined;
  let summary: PullManifest | undefined;
  try {
    await pipeline(unseal(ciphertext(file), id, key), createGunzip(), async input => {
      const stream = records(input);
      const first = await stream.next();
      if (first.done || !Array.isArray(first.value) || first.value[0] !== (opts ? "database" : "attachments"))
        throw new Error("收到的快照种类不符");
      if (opts) db = await importDatabase(stream, first.value[1] as number, opts, dir);
      let fd: number | undefined, ended = false;
      const links = new Map<string, string>();
      try {
        for await (const item of stream) {
          if (ended) throw new Error("快照结束后还有数据");
          if (Buffer.isBuffer(item)) {
            if (fd === undefined) throw new Error("快照缺少文件头");
            for (let at = 0; at < item.length;) {
              const n = writeSync(fd, item, at, item.length - at);
              if (!n) throw new Error("写入导入文件失败");
              at += n;
            }
            continue;
          }
          const [kind, name, data] = item;
          if (fd !== undefined) {
            if (kind !== "end-file") throw new Error("快照文件不完整");
            closeSync(fd);
            fd = undefined;
          } else if (kind === "end") {
            ended = true;
          } else if (kind === "library-git" && allowed.has("library") && !summary && (name === "sha1" || name === "sha256")) {
            const git = join(dir, "library", ".git");
            mkdirSync(git, { recursive: true, mode: 0o700 });
            const config = name === "sha256" ? "[core]\nrepositoryformatversion = 1\n[extensions]\nobjectFormat = sha256\n" : "[core]\nrepositoryformatversion = 0\n";
            writeFileSync(join(git, "config"), config, { flag: "wx", mode: 0o600 });
          } else if (kind === "manifest" && opts && !summary) {
            const m = manifest.parse(name);
            if (JSON.stringify(m.parts) !== JSON.stringify(opts.parts) || m.own !== !!opts.own || m.since !== (opts.strip && opts.since || null)
              || (m.repositories.length && !allowed.has("repositories"))) throw new Error("快照清单与本次请求不符");
            summary = m;
          } else {
            const to = target(dir, name, allowed);
            if (summary) throw new Error("快照清单后不能再添加文件");
            if (!opts && kind !== "file") throw new Error("附件只能是普通文件");
            mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
            if (kind === "dir") mkdirSync(to, { recursive: true, mode: 0o700 });
            else if (kind === "file" && typeof data === "number") fd = openSync(to, "wx", 0o600 | (data & 0o111));
            else if (kind === "link" && typeof data === "string" && !links.has(to) && portableLink(String(name), data)) links.set(to, data);
            else throw new Error("快照文件类型不合法");
          }
        }
        if (fd !== undefined || !ended || opts && !summary) throw new Error("快照不完整");
        // All parent directories are already real directories. Never extract through a link.
        for (const [to, link] of links) {
          if (lstatSync(to, { throwIfNoEntry: false })) throw new Error("快照文件路径重复");
          try { symlinkSync(link, to); }
          catch (e) { if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e; }
        }
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    });
    if (db && summary) return { ...db, manifest: summary };
    if (opts) throw new Error("快照缺少数据库或清单");
  } catch (e) {
    db?.db.close();
    throw e;
  }
}

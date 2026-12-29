import { createHash } from "node:crypto";
import { all, exec, one, run, type Db } from "../../../core/db.ts";

export type Asset = {
  name: string; kind: "file" | "dir" | "link" | "indexed"; mode: number; link: string | null;
  size: number; digest: string; content: number | null;
};

const PIECE = 256 * 1024;

/** Only on the encrypted import connection. Names, symlink targets, Git data and
 * ordinary bytes share its lifetime and key. A file being rewritten can be read
 * through the old handle until the last new piece has been written. */
export async function stagedFiles(db: Db) {
  await exec(db, `create table pull_assets(name text primary key, kind text not null, mode integer not null,
    link text, size integer not null, digest text not null, content integer);
    create table pull_bytes(content integer not null, part integer not null, body blob not null, primary key(content,part))`);
  let serial = 0;
  const stats = { received: 0, reused: 0, blocks: 0, indexed: 0, gitBases: 0 };
  const get = (name: string) => one<Asset>(db, "select * from pull_assets where name=?", name);
  async function* entries(prefix: string) {
    // Keyset pagination leaves no cursor open when a reader updates the same table.
    let after = prefix + "/";
    for (;;) {
      const rows = await all<Asset>(db, "select * from pull_assets where name>? and name<? order by name limit 128", after, prefix + "0");
      if (!rows.length) return;
      for (const row of rows) yield row;
      after = rows[rows.length - 1].name;
    }
  }
  async function put({ name, kind, mode, link, size, digest, content }: Asset) {
    await run(db, "insert into pull_assets(name,kind,mode,link,size,digest,content) values(?,?,?,?,?,?,?)", name, kind, mode, link, size, digest, content);
  }
  async function remove(name: string) {
    const was = await get(name);
    if (!was) return;
    if (was.content !== null) await run(db, "delete from pull_bytes where content=?", was.content);
    await run(db, "delete from pull_assets where name=?", name);
  }
  async function* read(entry: Asset | string) {
    const file = typeof entry === "string" ? await get(entry) : entry;
    if (!file || file.kind !== "file") throw new Error("加密导入区缺少文件");
    const hash = createHash("sha256");
    for (let part = 0, size = 0; size < file.size; part++) {
      const piece = await one<{ body: Buffer }>(db, "select body from pull_bytes where content=? and part=?", file.content, part);
      if (!piece || piece.body.length !== Math.min(PIECE, file.size - size)) throw new Error("暂存文件不完整");
      hash.update(piece.body);
      size += piece.body.length;
      yield piece.body;
    }
    if (hash.digest("hex") !== file.digest) throw new Error("暂存文件校验失败");
  }
  function writer(name: string, mode: number) {
    const content = ++serial, hash = createHash("sha256");
    let pending: Buffer | undefined, used = 0, part = 0, size = 0;
    const save = async (data: Buffer) => {
      await run(db, "insert into pull_bytes(content,part,body) values(?,?,?)", content, part++, data);
    };
    return {
      async append(bytes: Buffer) {
        hash.update(bytes);
        size += bytes.length;
        for (let at = 0; at < bytes.length;) {
          if (!used && bytes.length - at >= PIECE) {
            await save(bytes.subarray(at, at + PIECE));
            at += PIECE;
          } else {
            // The record decoder owns its buffers. A one-record file (most
            // notes and attachments) needs no per-file 256 KiB allocation.
            if (!used && bytes.length - at < PIECE) {
              pending = bytes.subarray(at);
              used = pending.length;
              break;
            }
            if (!pending || pending.length < PIECE) {
              const next = Buffer.allocUnsafe(PIECE);
              pending?.copy(next, 0, 0, used);
              pending = next;
            }
            const n = Math.min(PIECE - used, bytes.length - at);
            bytes.copy(pending, used, at, at + n);
            at += n;
            used += n;
            if (used === PIECE) { await save(pending); used = 0; }
          }
        }
      },
      async finish(previous?: Asset) {
        if (used) await save(pending!.subarray(0, used));
        const digest = hash.digest("hex");
        if (previous && digest === previous.digest) {
          await run(db, "delete from pull_bytes where content=?", content);
          return previous;
        }
        if (previous) await remove(name);
        const asset: Asset = { name, kind: "file", mode, link: null, size, digest, content };
        await put(asset);
        return asset;
      },
    };
  }
  async function replace(file: Asset, body: AsyncIterable<Buffer> | string) {
    const next = writer(file.name, file.mode);
    if (typeof body === "string") await next.append(Buffer.from(body));
    else for await (const chunk of body) await next.append(chunk);
    return next.finish(file);
  }
  /** Only bounded metadata and pages which need to be parsed for an erasure.
   * Copying, hashing, comparing and rewriting ordinary files always use read(). */
  async function text(name: string, limit = 8 * 1024 * 1024) {
    const file = await get(name);
    if (file?.kind !== "file") return;
    if (file.size > limit) throw new Error("本次操作需要解析的文件过大，已停止导入");
    const bytes = Buffer.allocUnsafe(file.size);
    let at = 0;
    for await (const chunk of read(file)) { chunk.copy(bytes, at); at += chunk.length; }
    return bytes.toString("utf8");
  }
  return { stats, get, entries, put, remove, read, writer, replace, text };
}
export type StagedFiles = Awaited<ReturnType<typeof stagedFiles>>;

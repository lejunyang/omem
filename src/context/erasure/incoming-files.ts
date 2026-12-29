import { existsSync, readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import { json } from "../../core/util.ts";
import type { SweepContext } from "./traces.ts";
import type { App } from "../../core/app.ts";
import type { StagedFiles } from "../../kernel/peers/assets/store.ts";

// Only the private App view of an incoming transfer uses the encrypted store.
// Local deletions and previously unpacked, offline imports keep their normal paths.
export const incomingFiles = new WeakMap<App, StagedFiles>();
export const incomingPath = (home: string, file: string) => relative(home, file).split(sep).join("/");
export async function pageText(app: App, file: string) {
  const assets = incomingFiles.get(app);
  if (assets) return assets.text(incomingPath(app.home, file));
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
}

/** Incoming frozen evaluation data is compressed. Scan compressed blobs and
 * filter rows directly between encrypted file handles, never in a worktree. */
async function* decompress(store: StagedFiles, file: string) {
  const decoder = new StringDecoder("utf8");
  const input = Readable.from(store.read(file), { objectMode: false });
  for await (const bytes of input.compose(createZstdDecompress())) yield decoder.write(bytes);
  yield decoder.end();
}

async function* lines(store: StagedFiles, file: string) {
  let pending = "";
  for await (const chunk of decompress(store, file)) {
    pending += chunk;
    let at = 0, end: number;
    while ((end = pending.indexOf("\n", at)) >= 0) {
      yield pending.slice(at, end);
      at = end + 1;
    }
    pending = pending.slice(at);
    if (pending.length > 16 * 1024 * 1024) throw new Error("评测记录过大，未能核对已删内容，已停止导入");
  }
  if (pending.length) yield pending;
}

export async function cleanWorlds(store: StagedFiles, c: SweepContext, hits: number) {
  let found = 0;
  async function drop(file: string, close: boolean) {
    if ((await store.get(file))?.kind !== "file") return;
    let tail = "";
    for await (const chunk of decompress(store, file)) {
      const text = tail + chunk;
      if (c.sole.find(text, close).length) {
        await store.remove(file);
        found++;
        return;
      }
      tail = text.slice(-4096);
    }
  }
  for await (const file of store.entries("evals/blobs"))
    if (/^evals\/blobs\/[a-f0-9]{2}\/[a-f0-9]{64}\.zst$/.test(file.name)) await drop(file.name, false);
  async function* rows(file: string) {
    const sources = file.endsWith("/sources.jsonl.zst");
    for await (const line of lines(store, file)) {
      const row = json<{ id?: unknown; source_id?: unknown; text?: { $blob?: string } }>(line, {});
      const id = String(sources ? row.id : row.source_id), related = c.sources.has(id);
      if (c.sources.get(id)) {
        const blob = row.text?.$blob;
        if (blob && /^[a-f0-9]{64}$/.test(blob)) await drop("evals/blobs/" + blob.slice(0, 2) + "/" + blob + ".zst", true);
        found++;
        continue;
      }
      const next = await (related ? c.all : c.sole).scrubStored(line, related);
      if (next !== null) found++;
      yield Buffer.from((next ?? line) + "\n");
    }
  }
  for await (const file of store.entries("evals/worlds")) {
    if (file.kind !== "file" || !/^evals\/worlds\/[^/]+\/rows\/[^/]+\.jsonl\.zst$/.test(file.name)) continue;
    const input = Readable.from(rows(file.name), { objectMode: false });
    await store.replace(file, input.compose(createZstdCompress()));
  }
  if (hits + found > 0) {
    for await (const file of store.entries("evals/cache")) await store.remove(file.name);
    await store.remove("evals/cache");
  }
  return { found, after: null };
}

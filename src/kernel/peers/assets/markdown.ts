import { StringDecoder } from "node:string_decoder";
import { rewriteRefs } from "../pull-data.ts";
import { relocate } from "../pull-repos.ts";
import type { StagedFiles } from "./store.ts";

type Maps = Parameters<typeof rewriteRefs>[1];

/** Keep a tail for references, path separators and multibyte text split across
 * blocks. Very long lines (base64, tables, generated reports) are not buffered. */
export async function* rewritten(input: AsyncIterable<Buffer>, maps: Maps, paths: Map<string, string>) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let margin = 2048;
  for (const path of paths.keys()) margin = Math.max(margin, path.length * 2 + 4);
  for (const path of paths.values()) margin = Math.max(margin, path.length * 2 + 4);
  const output = async (text: string) => Buffer.from(relocate(await rewriteRefs(text, maps), paths));
  for await (const bytes of input) {
    pending += decoder.write(bytes);
    if (pending.length < margin * 2) continue;
    let cut = pending.length - margin;
    // Prefer complete lines. With no newline nearby, move back to the start
    // of any citation or relocated path straddling the boundary.
    const line = pending.lastIndexOf("\n", cut);
    if (line >= cut - margin) cut = line + 1;
    else {
      const end = cut, from = cut - margin;
      const tail = pending.slice(from);
      for (const match of tail.matchAll(/src:[\w-]+(?:#L\d+(?:-L?\d+)?)?/g)) {
        if (from + match.index < end && from + match.index + match[0].length >= end) cut = from + match.index;
      }
      for (const [a, b] of paths) for (const path of [a, b, a.replaceAll("\\", "\\\\"), b.replaceAll("\\", "\\\\")]) {
        const at = tail.lastIndexOf(path, margin - 1);
        if (at >= 0 && at + path.length >= margin) cut = Math.min(cut, from + at);
      }
      if (cut > 0 && /[\ud800-\udbff]/.test(pending[cut - 1])) cut--;
    }
    if (cut) yield await output(pending.slice(0, cut));
    pending = pending.slice(cut);
  }
  pending += decoder.end();
  if (pending) yield await output(pending);
}

export async function rewriteStaged(files: StagedFiles, maps: Maps, paths: Map<string, string>) {
  for await (const entry of files.entries("library")) {
    if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
    // 与 Wiki 建索引的上限相同。整页识别代码围栏和跨块的链接，超大文件仍按块搬运。
    if (maps.pageLines && entry.size <= 8 * 1024 * 1024) {
      const body = await maps.pageLines((await files.text(entry.name))!);
      await files.replace(entry, relocate(await rewriteRefs(body, maps), paths));
    } else await files.replace(entry, rewritten(files.read(entry), maps, paths));
  }
}

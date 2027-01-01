import type { App } from "../../../core/app.ts";
import { one, run, setKv, type Db } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import type { Source } from "../store.ts";

/** 只收采集器从原件得到的正文。材料的自带属性不能替它证明某行出自原件。 */
type Original = { documentId: string; revision: string; content: string };
type Receipt = { binding: string; positions: number[] };
const key = (id: string) => "source_direct_lines:" + id;
const clean = (text: string) => text.replace(/\r\n?/g, "\n").split("\n").map(s => s.trimEnd());
const embedded = /<\s*\/?\s*(?:sheet|bitable|synced[_-](?:reference|source)|file|img|image|whiteboard|video|source|iframe|card|embed)\b|omem-file:/i;

function binding(s: Source) {
  const m = s.meta;
  if (s.kind !== "doc" || s.deletedAt || m.perReader !== true || m.ruleCapture ||
      ![m.capturedBy, m.documentId, m.revision].every(x => typeof x === "string" && x.trim())) return;
  return sha256(JSON.stringify([1, s.id, s.spaceId, s.uri, s.capturedAt, s.hash, m.capturedBy, m.documentId, m.revision]));
}

/** 重复的行用同一个编号。0 保留给内嵌占位符和找不到原文的行，不能跨过去拼接。 */
function dictionary(lines: string[]) {
  const ids = new Map<string, number>();
  lines.forEach((text, index) => {
    if (!ids.has(text) && !embedded.test(text)) ids.set(text, index + 1);
  });
  return ids;
}

/** 对照只留原文行在本地的序号，不保留另一份正文、表格内容或访问凭证。 */
export function directReceipt(source: Source, text: string, reader: string, original: Original): Receipt | null {
  const stamp = binding(source);
  if (!stamp || source.meta.capturedBy !== reader || source.meta.documentId !== original.documentId ||
      source.meta.revision !== original.revision || source.hash !== sha256(text) || !original.content.trim()) return null;
  const ids = dictionary(clean(text));
  const blocked: string[] = [];
  const positions = clean(original.content).map(line => {
    const inside = blocked.length > 0;
    for (const match of line.matchAll(/<\s*(\/?)\s*(sheet|bitable|synced[_-](?:reference|source)|iframe|embed)\b[^>]*>/gi)) {
      const name = match[2].toLowerCase();
      if (match[1]) {
        if (blocked.at(-1) === name) blocked.pop();
      } else if (!/\/\s*>$/.test(match[0])) blocked.push(name);
    }
    return inside || blocked.length ? 0 : ids.get(line) ?? 0;
  });
  return { binding: stamp, positions };
}

export async function recordDirectLines(app: App, id: string, reader: string, original: Original) {
  const { getSource, sourceText } = await import("../store.ts");
  const s = await getSource(app, id);
  if (s.id !== id || !binding(s)) return;
  const proof = directReceipt(s, await sourceText(app, id), reader, original);
  if (proof) await setKv(app.db, key(id), JSON.stringify(proof));
}

export async function forgetDirectLines(db: Db, id: string) {
  await run(db, "delete from kv where key=?", key(id));
}

const series = (ids: number[]) => "," + ids.join(",") + ",";
const unique = (all: string, part: string) => {
  const index = all.indexOf(part);
  return index !== -1 && index === all.lastIndexOf(part);
};

/** 行段须在同版原文和本地各出现恰好一次。整篇、重复段、空行或部分相同均不能作证。 */
export function directMatcher(s: Source, text: string, proof: Receipt | null) {
  if (!proof || !proof.binding || proof.binding !== binding(s) || s.hash !== sha256(text) ||
      !Array.isArray(proof.positions)) return null;
  const lines = clean(text);
  if (!proof.positions.every(i => Number.isSafeInteger(i) && i >= 0 && i <= lines.length)) return null;
  const ids = dictionary(lines), positions = lines.map(line => ids.get(line) ?? 0);
  const before = series(proof.positions), after = series(positions);
  return (from?: number, to = from) => {
    if (!from || !to || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to > lines.length) return false;
    const segment = positions.slice(from - 1, to);
    if (segment.includes(0) || !lines.slice(from - 1, to).some(line => line.trim())) return false;
    const needle = series(segment);
    return unique(before, needle) && unique(after, needle);
  };
}

export async function directLines(app: App, s: Source, text: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(s.id));
  return row ? directMatcher(s, text, json<Receipt | null>(row.value, null)) : null;
}

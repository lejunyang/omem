import type { SourceDisplay } from "../../kernel/modules/plugins/types.ts";
import { extname } from "node:path";
import { EMBED_CHARS } from "../search/vectors/embed-limit.ts";
import { parseCode, type CodeOutline } from "./code/code.ts";

export type Chunk = {
  kind: "section" | "symbol" | "window" | "message" | "file";
  title: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  text: string;
  /** Chats: when the latest message in it was sent, if a line says so (`sentAt`). */
  at?: string;
};

const MAX_CHUNK = 2400;
const TARGET = 1400;

/** Split a line range (0-based, inclusive) into windows near TARGET chars, preferring blank-line breaks. */
function windows(lines: string[], start: number, end: number, base: Omit<Chunk, "lineStart" | "lineEnd" | "text">, ranges: [number, number][] = []): Chunk[] {
  const out: Chunk[] = [];
  let from = start;
  let size = 0;
  let record = 0;
  for (let i = start; i <= end; i++) {
    size += lines[i].length + 1;
    while (record < ranges.length && i + 1 >= ranges[record][1]) record++;
    if (record < ranges.length && i + 1 >= ranges[record][0]) continue;
    const atBreak = !lines[i].trim();
    if ((size >= TARGET && atBreak) || size >= MAX_CHUNK || i === end) {
      const text = lines.slice(from, i + 1).join("\n");
      if (text.trim()) out.push({ ...base, lineStart: from + 1, lineEnd: i + 1, text });
      from = i + 1;
      size = 0;
    }
  }
  return out;
}

export function chunkMarkdown(text: string, title: string): Chunk[] {
  const lines = text.split("\n");
  const heads: { line: number; level: number; title: string }[] = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ line: i, level: m[1].length, title: m[2] });
  });
  const out: Chunk[] = [];
  const stack: { level: number; title: string }[] = [];
  const bounds = [{ line: 0, level: 0, title: "" }, ...heads];
  for (let h = 0; h < bounds.length; h++) {
    const head = bounds[h];
    const end = (h + 1 < bounds.length ? bounds[h + 1].line : lines.length) - 1;
    if (head.level) {
      while (stack.length && stack[stack.length - 1].level >= head.level) stack.pop();
      stack.push({ level: head.level, title: head.title });
    }
    if (end < head.line) continue;
    const path = stack.map((s) => s.title).join(" / ");
    const base = { kind: "section" as const, title: head.title || title, path };
    out.push(...windows(lines, head.line, end, base));
  }
  return out;
}

export function chunkPlain(text: string, title: string): Chunk[] {
  const lines = text.split("\n");
  if (!lines.length) return [];
  return windows(lines, 0, lines.length - 1, { kind: "window", title, path: "" });
}

const MINUTE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})|^\*\*[^*]{1,20}\*\*（(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/;
/** When a message was sent, from the minute its line begins with (UTC): `[2026-12-30 10:03] 小王: …`, or `**本人**（2026-12-30 10:03）：…` in the sessions of other agents (app/hooks.ts). */
export function sentAt(line: string): string | undefined {
  const m = MINUTE.exec(line);
  return m ? `${(m[1] ?? m[2]).replace(" ", "T")}:00.000Z` : undefined;
}

/** Which way `cutChat` cuts: raised when it cuts another way. Chats of an earlier number are cut again in the background (jobs/recut.ts); the queries for them name each (chunk-index.ts). */
export const CHAT_CUT = 1;
/** First and last line of a segment, counted from 1. */
export type LineRange = readonly [from: number, to: number];

/**
 * Chat transcripts: one line per message, "[time] speaker: text". A segment ends with a message, is embedded whole, and
 * begins with the last messages of the one before (a fifth of it at most), so that an answer stays with its question.
 * A message too long for one is cut into pieces, all on its line: their text is not the line's.
 *
 * Cut from the front: a segment depends on nothing after it, but for the last, which takes what is left. So a chat that
 * grew is cut on from the segment before its last (`after`), and some lines in the middle from the one before them, up to `to`.
 */
export function cutChat(lines: readonly string[], title: string, after: LineRange | null = null, to = lines.length): Chunk[] {
  const room = Math.max(EMBED_CHARS / 4, EMBED_CHARS - title.length - 1), aim = Math.min(TARGET, Math.floor((room * 3) / 4));
  const size = (a: number, b: number) => { let n = b - a; for (let i = a; i <= b; i++) n += lines[i - 1].length; return n; };
  const out: Chunk[] = [];
  const add = (from: number, end: number, text: string) => {
    // Not the time of the last line: older messages that were captured later come after newer ones.
    const at = lines.slice(from - 1, end).flatMap((l) => sentAt(l) ?? []).sort().at(-1);
    out.push({ kind: "message", title, path: "", lineStart: from, lineEnd: end, text, ...(at && { at }) });
  };
  let prev = after, next = after ? after[1] + 1 : 1;
  for (;;) {
    while (next <= to && !lines[next - 1].trim()) next++;
    if (next > to) return out;
    if (lines[next - 1].length > room) {
      for (const piece of pieces(lines[next - 1], aim)) add(next, next, piece);
      prev = [next, next];
      next++;
      continue;
    }
    let from = next;
    const most = prev ? Math.min(size(...prev), aim) / 5 : 0;
    while (prev && from > prev[0] && size(from - 1, next - 1) <= most && size(from - 1, next) <= room) from--;
    while (!lines[from - 1].trim()) from++;
    let end = next, n = next, held = size(from, next), all = held;
    while (n < to && all + 1 + lines[n].length <= room) all += 1 + lines[n++].length;
    if (n === to) end = to;
    else while (held < aim && held + 1 + lines[end].length <= room) held += 1 + lines[end++].length;
    while (!lines[end - 1].trim()) end--;
    add(from, end, lines.slice(from - 1, end).join("\n"));
    prev = [from, end];
    next = end + 1;
  }
}

/** Where a piece of a message may end, the better places first: a line of it (kept as ` ⏎ `), a sentence, a word. */
const BREAKS = [/ ⏎ /g, /[。！？；]|[.!?;] /g, /[\s，、,：:]/g];
/** A line in even pieces of `size`, at most a fifth more, each ending where something in it ends if that is near. */
export function pieces(line: string, size: number): string[] {
  const out: string[] = [], count = Math.ceil(line.length / size), near = Math.floor(size / 10);
  let from = 0;
  for (let k = 1; k < count; k++) {
    const at = Math.round((line.length * k) / count), around = line.slice(at - near, at + near);
    let end = 0;
    for (const re of BREAKS) {
      for (const m of around.matchAll(re)) {
        const here = at - near + m.index + m[0].length;
        if (!end || Math.abs(here - at) < Math.abs(end - at)) end = here;
      }
      if (end) break;
    }
    // Not through the middle of an emoji.
    if (!end) end = /[\uDC00-\uDFFF]/.test(line[at]) ? at + 1 : at;
    out.push(line.slice(from, end));
    from = end;
  }
  return [...out, line.slice(from)];
}

export function chunkCode(path: string, text: string): { chunks: Chunk[]; outline: CodeOutline } {
  const outline = parseCode(path, text);
  const lines = text.split("\n");
  const out: Chunk[] = [];
  const covered = new Array<boolean>(lines.length).fill(false);
  // Symbol chunks: top-level declarations (classes are split into members when large).
  for (const s of outline.symbols) {
    if (s.parent && outline.symbols.find((p) => p.qname === s.parent && p.lineEnd - p.lineStart < 120)) continue;
    const isBigContainer = outline.symbols.some((c) => c.parent === s.qname) && s.lineEnd - s.lineStart >= 120;
    if (isBigContainer) continue;
    const start = s.docStart ?? s.lineStart;
    const base = { kind: "symbol" as const, title: s.qname, path: `${path}#${s.qname}` };
    const pieces = windows(lines, start - 1, s.lineEnd - 1, base);
    for (const p of pieces) out.push(p);
    for (let i = start - 1; i < s.lineEnd; i++) covered[i] = true;
  }
  // Remaining lines (imports, top-level statements, templates) as file windows.
  let i = 0;
  while (i < lines.length) {
    if (covered[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < lines.length && !covered[j + 1]) j++;
    const slice = lines.slice(i, j + 1).join("\n");
    if (slice.trim()) out.push(...windows(lines, i, j, { kind: "file", title: path, path }));
    i = j + 1;
  }
  out.sort((a, b) => a.lineStart - b.lineStart);
  return { chunks: out, outline };
}

const CODE_EXT = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".py", ".go", ".rs", ".java", ".kt", ".kts", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php", ".lua", ".scala", ".sh", ".bash", ".ps1", ".sql", ".dart", ".m", ".mm", ".zig", ".ex", ".exs", ".erl", ".hs", ".clj",
  ".cxx", ".hh", ".hxx", ".sc", ".ml", ".mli", ".res", ".resi", ".sol", ".el", ".elm", ".ocaml", ".fs", ".r", ".jl", ".nim", ".v", ".groovy",
]);
const CONFIG_EXT = new Set([".json", ".toml", ".yaml", ".yml", ".xml", ".ini", ".gradle", ".properties", ".css", ".scss", ".less", ".html"]);

export function classify(path: string): "code" | "doc" | "config" {
  const ext = extname(path).toLowerCase();
  if (CODE_EXT.has(ext)) return "code";
  if (CONFIG_EXT.has(ext) || /(^|\/)(Dockerfile|Makefile|\.env\.example)$/.test(path)) return "config";
  return "doc";
}

/** A source-code file a change is measured by: not docs, configs, lock files, styles or minified bundles. */
export function isSourceFile(path: string) {
  return classify(path) === "code" && !/\.min\.[cm]?js$/i.test(path);
}

export function chunkSource(kind: string, uri: string, title: string, text: string, display?: SourceDisplay): { chunks: Chunk[]; outline?: CodeOutline } {
  if (display) {
    const lines = text.split("\n");
    const ranges = display.kind === "records" ? display.items.map(item => item.lines) : [...display.rowLines];
    ranges.sort(([a], [b]) => a - b);
    return { chunks: windows(lines, 0, lines.length - 1, { kind: "section", title, path: "" }, ranges) };
  }
  if (kind === "code") {
    const kindOf = classify(uri);
    if (kindOf === "code") return chunkCode(uri, text);
    return { chunks: chunkPlain(text, title).map((c) => ({ ...c, kind: "file", path: uri })) };
  }
  if (kind === "chat") return { chunks: cutChat(text.split("\n"), title) };
  if (/\.(md|markdown|mdx)$/i.test(uri) || /^#{1,6}\s/m.test(text)) return { chunks: chunkMarkdown(text, title) };
  return { chunks: chunkPlain(text, title) };
}

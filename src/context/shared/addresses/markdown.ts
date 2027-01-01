import { addressOf, hrefFor, sourceRange, type Address, type PageBase } from "./address.ts";

/** 记录原串区间，改写时只替换命中的链接，不重新排版整份 Markdown。 */
export type MarkdownLink = {
  start: number; end: number; raw: string; label: string; href: string; syntax: "wiki" | "link";
  target?: Address;
  /** 普通链接目标的半开区间。标题、括号和可选的说明原样保留。 */
  destination?: [number, number];
};

const blank = (s: string) => s.replace(/[^\r\n]/g, " ");
// An HTML-looking tag in a code span is an example, not the start of an HTML
// block. Whichever opens first owns its contents, including the other marker.
function inlineMask(output: string) {
  const tokens = [...output.matchAll(/`+|<!--|<(code|pre|script|style)\b(?=[^>\n]*>)|\n[ \t\r]*\n/gi)];
  if (!tokens.length) return output;
  const next = new Map<number, number>(), closes: (number | undefined)[] = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    const mark = tokens[i][0];
    if (mark[0] === "\n") next.clear();
    if (mark[0] !== "`") continue;
    closes[i] = next.get(mark.length);
    next.set(mark.length, tokens[i].index! + mark.length);
  }
  let at = 0, text = "";
  for (const [i, token] of tokens.entries()) {
    const start = token.index!, mark = token[0];
    if (start < at || mark[0] === "\n") continue;
    let end = closes[i];
    if (mark[0] === "<") {
      const close = token[1] ? new RegExp("</" + token[1] + "\\s*>", "ig") : /-->/g;
      close.lastIndex = start + mark.length;
      end = close.test(output) ? close.lastIndex : output.length;
    }
    if (end === undefined) continue;
    text += output.slice(at, start) + blank(output.slice(start, end));
    at = end;
  }
  return text + output.slice(at);
}

/** 围栏、缩进代码、行内示例和反斜线保护的位置留白，换行和 UTF-16 偏移保持不变。 */
export function proseMask(body: string) {
  let fence = "", output = "", depth = 0;
  const items: number[] = [];
  for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const content = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const quote = line.slice(0, line.length - content.length).split(">").length - 1;
    if (!fence && quote !== depth && content.trim()) { items.length = 0; depth = quote; }
    // A continuation may start four spaces into a numbered list. Count code
    // indentation relative to the item, while preserving the original offsets.
    const indent = content.match(/^ */)![0].length;
    if (!fence && content.trim()) while (items.length && indent < items.at(-1)!) items.pop();
    let rest = content.slice(Math.min(indent, items.at(-1) ?? 0));
    const item = !fence && /^ {0,3}(?:[-+*]|\d{1,9}[.)])( {1,4})(?=\S)/.exec(rest);
    if (item) {
      items.push((items.at(-1) ?? 0) + item[0].length);
      rest = rest.slice(item[0].length);
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rest.trimEnd());
    if (fence) {
      if (open && open[1].startsWith(fence) && !open[2].trim()) fence = "";
      output += blank(line);
    } else if (open && (open[1][0] !== "`" || !open[2].includes("`"))) {
      fence = open[1];
      output += blank(line);
    } else output += /^(?: {4}|\t)/.test(rest) ? blank(line) : line;
  }
  return inlineMask(output.replace(/\\[\\`[\]<>!()]/g, blank));
}

/** 支持旧双括号、行内 Markdown 链接和包在尖括号里的 omem 地址、材料编号。图片不当作文内证据。 */
export function markdownLinks(body: string, base?: PageBase): MarkdownLink[] {
  const mask = proseMask(body), links: MarkdownLink[] = [];
  // href 可包含配对括号，空格通过 %20 或尖括号表达。用原文区间取 label，保留行内样式。
  const pattern = /(?<!!)\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]|(?<!!)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\([ \t]*(?:<([^>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)|<((?:omem:\/\/spaces\/|src:)[^<>\s]+)>/g;
  for (const m of mask.matchAll(pattern)) {
    const start = m.index!, end = start + m[0].length, raw = body.slice(start, end);
    if (m[1] !== undefined) {
      // 表格中的双括号链接常把标题分隔符写成 \|，反斜线不是路径的一部分。
      const key = (m[2] === undefined ? m[1] : m[1].replace(/\\$/, "")).trim();
      const href = "wiki:" + key;
      const label = m[2] ? raw.slice(raw.indexOf("|") + 1, -2) : key.split("#")[0].split("/").at(-1) || key;
      links.push({ start, end, raw, label, syntax: "wiki", href, target: addressOf(href, base) });
    } else {
      const span = m[4] ?? m[5] ?? m[6];
      const begin = m[6] ? 1 : m[0].indexOf(span, m[3].length + 3);
      if (begin < 0) continue;
      const href = raw.slice(begin, begin + span.length);
      const label = m[6] ? href : raw.slice(1, 1 + m[3].length);
      links.push({ start, end, raw, label, syntax: "link", href, target: addressOf(href, base),
        ...(!m[6] && { destination: [start + begin, start + begin + span.length] as [number, number] }) });
    }
  }
  return links;
}

export function changeHref(link: MarkdownLink, href: string) {
  if (link.syntax === "wiki") return "[" + link.label.replace(/([[\]])/g, "\\$1") + "](" + href + ")";
  if (!link.destination) return "<" + href + ">";
  const [from, to] = link.destination;
  return link.raw.slice(0, from - link.start) + href + link.raw.slice(to - link.start);
}

/** 换掉原文的一段，位置按原文算。 */
export type Change = { at: number; end: number; text: string };
/** 正文的一段：原文，和换过以后的样子。 */
export type Piece = { raw: string; text: string };

/** 在换掉的地方把正文切开，原文和换过的样子逐段对应。重叠时以先开始的为准。 */
export function pieces(body: string, changes: readonly Change[]): Piece[] {
  const out: Piece[] = [], same = (to?: number) => { const raw = body.slice(cursor, to); out.push({ raw, text: raw }); };
  let cursor = 0;
  for (const { at, end, text } of [...changes].sort((a, b) => a.at - b.at)) if (at >= cursor) {
    same(at);
    out.push({ raw: body.slice(at, end), text });
    cursor = end;
  }
  same();
  return out;
}
export const changed = (body: string, changes: readonly Change[]) => pieces(body, changes).map(p => p.text).join("");

/** 按其中一种写法数，取第 from 到 to 个字。只占到引用的一半时，那半截就照这种写法留下。 */
export function cut(parts: readonly Piece[], form: keyof Piece, from: number, to = Infinity): Piece[] {
  let at = 0;
  return parts.flatMap(p => {
    const text = p[form].slice(Math.max(0, from - at), Math.max(0, to - at));
    at += p[form].length;
    return !text ? [] : text === p[form] ? [p] : [{ raw: text, text }];
  });
}

export function replaceLinks(body: string, links: readonly MarkdownLink[], render: (link: MarkdownLink) => string | undefined) {
  return changed(body, links.flatMap(link => {
    const text = render(link);
    return text === undefined || text === link.raw ? [] : [{ at: link.start, end: link.end, text }];
  }));
}

/** 链接目标在正文里从哪里开始。 */
export const hrefStart = (link: MarkdownLink) => link.destination?.[0] ?? link.start + 1;
/** 把引用的地址换成材料编号，标题、行段和说明不动。 */
export const citeById = (link: MarkdownLink, id: string): Change =>
  ({ at: hrefStart(link), end: hrefStart(link) + link.href.split("#")[0].length, text: "src:" + id });

export type Citation = { ref: string; lineStart: number | null; lineEnd: number | null };
export const evidence = (a?: Address) => a?.kind === "sources" || a?.kind === "definitions";
export const withoutLines = (a: Address) => hrefFor({ ...a, fragment: undefined });

export function citationOf({ target, href }: MarkdownLink): Citation | undefined {
  if (target && evidence(target)) {
    const range = sourceRange(target.fragment);
    if (range) return { ref: withoutLines(target), lineStart: range.from ?? null, lineEnd: range.to ?? null };
  }
  const m = /^src:([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(href);
  if (!m) return;
  try {
    return { ref: decodeURIComponent(m[1]), lineStart: m[2] ? Number(m[2]) : null, lineEnd: m[2] ? Number(m[3] ?? m[2]) : null };
  } catch { return; }
}

// A lead can contain a Markdown citation to a different object. Do not send its address before validating it.
export const redactLinks = (s: string) => s.replace(/\[[^\]]*]\([^)]*\)|\[\[[^\]]*]]|(?:src|mem|msg|page|item|run|pf|sf|req|omem|chat|person|wiki|conv):[^\s）)]+|https?:\/\/[^\s]+/gi, "…");

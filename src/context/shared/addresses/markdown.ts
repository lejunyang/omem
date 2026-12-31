import { addressOf, hrefFor, sourceRange, type Address, type PageBase } from "./address.ts";

/** 记录原串区间，改写时只替换命中的链接，不重新排版整份 Markdown。 */
export type MarkdownLink = {
  start: number; end: number; raw: string; label: string; href: string; syntax: "wiki" | "link";
  target?: Address;
  /** 普通链接目标的半开区间。标题、括号和可选的说明原样保留。 */
  destination?: [number, number];
};

const blank = (s: string) => s.replace(/[^\r\n]/g, " ");
const ticks = /`+/g;

/** 围栏、缩进代码、行内示例和反斜线保护的位置留白，换行和 UTF-16 偏移保持不变。 */
export function proseMask(body: string) {
  let fence = "", output = "";
  for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const content = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content.trimEnd());
    if (fence) {
      if (open && open[1].startsWith(fence) && !open[2].trim()) fence = "";
      output += blank(line);
    } else if (open && (open[1][0] !== "`" || !open[2].includes("`"))) {
      fence = open[1];
      output += blank(line);
    } else output += /^(?: {4}|\t)/.test(content) ? blank(line) : line;
  }
  output = output.replace(/<!--[\s\S]*?(?:-->|$)|<(code|pre|script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, blank)
    .replace(/\\[\\`[\]<>!()]/g, blank);
  if (!output.includes("`")) return output;
  // 相同长度的反引号配对。未闭合的反引号不吞掉后面的链接。
  const spans = [...output.matchAll(ticks)];
  const next = new Map<number, number>(), closes: (number | undefined)[] = [];
  for (let i = spans.length - 1; i >= 0; i--) {
    const n = spans[i][0].length;
    closes[i] = next.get(n);
    next.set(n, i);
  }
  let at = 0, text = "";
  for (let i = 0; i < spans.length; i++) {
    const j = closes[i];
    if (j === undefined) continue;
    const start = spans[i].index!, end = spans[j].index! + spans[j][0].length;
    text += output.slice(at, start) + blank(output.slice(start, end));
    at = end;
    i = j;
  }
  return text + output.slice(at);
}

/** 支持旧双括号、行内 Markdown 链接和包在尖括号里的 omem 地址。图片不当作文内证据。 */
export function markdownLinks(body: string, base?: PageBase): MarkdownLink[] {
  const mask = proseMask(body), links: MarkdownLink[] = [];
  // href 可包含配对括号，空格通过 %20 或尖括号表达。用原文区间取 label，保留行内样式。
  const pattern = /(?<!!)\[\[([^\]\n|]+)(?:\|([^\]\n]*))?\]\]|(?<!!)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\([ \t]*(?:<([^>\n]+)>|((?:[^\s()<>]|\([^\s()]*\))+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*\)|<(omem:\/\/spaces\/[^<>\s]+)>/g;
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

export function replaceLinks(body: string, links: readonly MarkdownLink[], render: (link: MarkdownLink) => string | undefined) {
  let text = "", cursor = 0;
  for (const link of links) {
    const next = render(link);
    if (next === undefined || next === link.raw) continue;
    text += body.slice(cursor, link.start) + next;
    cursor = link.end;
  }
  return text + body.slice(cursor);
}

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

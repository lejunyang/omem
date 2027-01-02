import { marked, type Token } from "marked";
import { sha256 } from "../../../core/util.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { addressOf, sourceRange } from "../../shared/addresses/address.ts";
import { evidence, withoutLines } from "../../shared/addresses/markdown.ts";
import { isWikiKnowledgePage } from "../pages/kind.ts";
import { checkModes, fieldKinds } from "./field-list.ts";
import { headingOf, type Section, type SectionField } from "./schema.ts";

export const applies = (space: string, slug: string, kind = "page") =>
  fieldKinds.includes(kind) && knownKind(space, kind) && isWikiKnowledgePage(space, slug, kind);

const written = (f: SectionField) => f.type === "date" ? "日期，如 2026-12-31" : f.type === "number" ? "数字" : f.type === "choice" ? f.options!.join("、") + " 选一个" : "";
/** 给规划和写作的一句：每个字段在哪一节、写成什么样、缺了怎样。 */
export const fieldNote = (s: Section) => s.fields?.map(f => {
  const what = [headingOf(f) === f.name.normalize("NFKC") ? "" : f.name, written(f)].filter(Boolean).join("，");
  return `「${f.heading ?? f.name}」${what && `写${what}，`}${checkModes[f.check]}`;
}).join("。") ?? "";
export const fieldsRevision = (s: Section) => sha256(JSON.stringify([s.id, s.kind, s.fields ?? []]));

export type Citation = { id: string; from: number; to: number };
export type Passage = { heading: string; start: number; end: number; text: string; cites: Citation[] };
/** filled 写了；empty 没写；conflict 有同名小节；mistyped 写的读不成这种类型；unproven 要引用原文却没有。 */
export type FieldState = "filled" | "empty" | "conflict" | "mistyped" | "unproven";
export type Match = { rule: SectionField; parts: Passage[]; state: FieldState; value?: string | number };

/** Top-level Markdown headings only. A nested heading starts a new passage, even inside another mapped section. */
export function passages(body: string) {
  const out: Passage[] = [];
  let at = 1, current: Passage | undefined;
  for (const t of marked.lexer(body.replace(/\r\n?/g, "\n"))) {
    const start = at;
    at += (t.raw.match(/\n/g) ?? []).length;
    if (t.type === "heading") {
      current = undefined;
      if (t.depth > 1 && /^ {0,3}#{2,6}\s/.test(t.raw)) {
        current = { heading: t.text.trim().normalize("NFKC"), start, end: start, text: "", cites: [] };
        out.push(current);
      }
      continue;
    }
    if (!current || !["paragraph", "list", "table"].includes(t.type)) continue;
    const block = current;
    const snippets: string[] = [];
    marked.walkTokens([t] as Token[], token => {
      if (token.type === "link") {
        const match = /^src:([\w-]+)#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(token.href);
        // 存下来的页面引用写的是完整地址，没换成材料编号时也算引用了，能不能核实另查。
        const target = match ? undefined : addressOf(token.href), range = target && evidence(target) ? sourceRange(target.fragment) : undefined;
        const cite = match ? { id: match[1], from: Number(match[2]), to: Number(match[3] ?? match[2]) }
          : target && range?.from ? { id: withoutLines(target), from: range.from, to: range.to ?? range.from } : undefined;
        if (cite && cite.to >= cite.from && token.raw.includes("](" + token.href + ")")) block.cites.push(cite);
      }
      if (token.type === "codespan" || token.type === "text" && !token.tokens?.length) snippets.push(token.text);
    });
    const text = snippets.join(" ").trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
    block.text = [block.text, text].filter(Boolean).join("\n");
    block.end = start + (t.raw.trimEnd().match(/\n/g) ?? []).length;
  }
  return out;
}

const DATE = /(?<!\d)(\d{4})\s*(?:年|[-/.])\s*(\d{1,2})(?!\d)(?:\s*(?:月|[-/.])\s*(\d{1,2})(?!\d))?/g;
const NUMBER = /(?<![\d.])-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/;
const TIMES: Record<string, number> = { 万: 1e4, 亿: 1e8 };

/** 按字段的类型读小节里的文字，读不出来是 undefined。只写到月的日期算那个月的第一天。 */
export function fieldValue(f: Pick<SectionField, "type" | "options">, text: string): string | number | undefined {
  const said = text.normalize("NFKC").trim();
  if (f.type === "date") {
    for (const [, y, m, d = "1"] of said.matchAll(DATE)) {
      const day = [y, m.padStart(2, "0"), d.padStart(2, "0")].join("-"), at = Date.parse(day + "T00:00:00Z");
      if (Number.isFinite(at) && new Date(at).toISOString().startsWith(day)) return day;
    }
    return;
  }
  if (f.type === "number") {
    const m = NUMBER.exec(said);
    return m ? Number(m[0].replaceAll(",", "")) * (TIMES[said.slice(m.index + m[0].length).trim()[0]] ?? 1) : undefined;
  }
  if (f.type === "choice") {
    const met = f.options!.filter(o => said.includes(o.normalize("NFKC")));
    // “已生效”里也有“生效”，以长的为准。
    const left = met.filter(o => !met.some(p => p !== o && p.includes(o)));
    return left.length === 1 ? left[0] : undefined;
  }
  return said || undefined;
}

export function inspectFields(rules: SectionField[], blocks: Passage[]): Match[] {
  return rules.map(rule => {
    const parts = blocks.filter(b => b.heading === headingOf(rule) && b.text);
    const value = parts.length === 1 ? fieldValue(rule, parts[0].text) : undefined;
    const state = !parts.length ? "empty" : parts.length > 1 ? "conflict" : value === undefined ? "mistyped"
      : rule.check === "evidence" && !parts[0].cites.length ? "unproven" : "filled";
    return { rule, parts, state, ...(value !== undefined && { value }) };
  });
}

const wrongType = (f: SectionField) => f.type === "date" ? "里没有日期，写成 2026-12-31 这样" : f.type === "number" ? "里没有数字" : `要写 ${f.options?.join("、")} 里的一个`;

/** Existing gaps stay editable. Reject new violations of an explicitly selected requirement. */
export function fieldIssues(s: Section, body: string, before?: string) {
  const errors: string[] = [], notes: string[] = [];
  if (!s.fields?.length) return { errors, notes };
  const prior = before === undefined ? [] : inspectFields(s.fields, passages(before));
  for (const [i, m] of inspectFields(s.fields, passages(body)).entries()) {
    if (m.state === "filled") continue;
    const old = prior[i];
    const unchanged = old?.state === m.state && JSON.stringify(old.parts.map(p => [p.text, p.cites])) === JSON.stringify(m.parts.map(p => [p.text, p.cites]));
    const how = m.state === "empty" ? "缺这一节或正文" : m.state === "conflict" ? "有同名小节，先区分各自用途"
      : m.state === "mistyped" ? wrongType(m.rule) : "缺本节的原文引用，写成 [依据](src:材料编号#L起-L止)";
    (m.rule.check === "hint" || unchanged ? notes : errors).push(`栏目「${s.name}」的「${m.rule.heading ?? m.rule.name}」${how}。没有依据时保留缺口，不猜结论。`);
  }
  return { errors, notes };
}

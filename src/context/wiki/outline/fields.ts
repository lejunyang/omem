import { marked, type Token } from "marked";
import { sha256 } from "../../../core/util.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { isWikiKnowledgePage } from "../pages/kind.ts";
import { checkModes, fieldKinds, pageFields } from "./field-list.ts";
import type { Mapping, Section } from "./schema.ts";

export const applies = (space: string, slug: string, kind = "page") =>
  fieldKinds.includes(kind) && knownKind(space, kind) && isWikiKnowledgePage(space, slug, kind);

export const mappingNote = (s: Section) => s.mappings?.map(m => `「${m.heading}」写${pageFields[m.field]}，${checkModes[m.mode]}`).join("。") ?? "";
export const mappingRevision = (s: Section) => sha256(JSON.stringify([1, s.id, s.kind, s.body,
  s.mappings?.map(m => [m.field, m.heading, m.mode]) ?? []]));

export type Citation = { id: string; from: number; to: number };
export type Passage = { heading: string; start: number; end: number; text: string; cites: Citation[] };
export type Match = { rule: Mapping; parts: Passage[]; state: "filled" | "empty" | "conflict" | "unproven" };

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
        if (match && Number(match[3] ?? match[2]) >= Number(match[2]) && token.raw.includes("](" + token.href + ")"))
          block.cites.push({ id: match[1], from: Number(match[2]), to: Number(match[3] ?? match[2]) });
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

export function inspectMappings(rules: Mapping[], blocks: Passage[]): Match[] {
  return rules.map(rule => {
    const parts = blocks.filter(b => b.heading === rule.heading.normalize("NFKC") && b.text);
    return { rule, parts, state: !parts.length ? "empty" : parts.length > 1 ? "conflict"
      : rule.mode === "evidence" && !parts[0].cites.length ? "unproven" : "filled" };
  });
}

/** Existing gaps stay editable. Reject new violations of an explicitly selected requirement. */
export function mappingIssues(s: Section, body: string, before?: string) {
  const errors: string[] = [], notes: string[] = [];
  if (!s.mappings?.length) return { errors, notes };
  const prior = before === undefined ? [] : inspectMappings(s.mappings, passages(before));
  for (const [i, m] of inspectMappings(s.mappings, passages(body)).entries()) {
    if (m.state === "filled") continue;
    const old = prior[i];
    const unchanged = old?.state === m.state && JSON.stringify(old.parts.map(p => [p.text, p.cites])) === JSON.stringify(m.parts.map(p => [p.text, p.cites]));
    const how = m.state === "empty" ? "缺这一节或正文" : m.state === "conflict" ? "有同名小节，先区分各自用途" : "缺本节的原文引用，写成 [依据](src:材料编号#L起-L止)";
    (m.rule.mode === "hint" || unchanged ? notes : errors).push(`栏目「${s.name}」的「${m.rule.heading}」${how}。没有依据时保留缺口，不猜结论。`);
  }
  return { errors, notes };
}

import { definitionKey } from "../../metrics/identity.ts";
import { queryTerms, terms } from "../tokenize.ts";
import type { Document, Location, Term } from "./catalog.ts";

export const reasons = {
  reference: "原引用", path: "文件路径", table: "完整表名", column: "字段名", short: "短名", alias: "别名",
  title: "标题", question: "常见问法", usage: "适用场景", warning: "易混条件", pending: "待确认",
  about: "说明", note: "原文线索", meaning: "字段含义", values: "字段取值", filter: "筛选条件", related: "已核对的原文",
};
export type Match = Location & {
  href?: string; matched: keyof typeof reasons; from?: number; to?: number; conflict?: boolean; hint?: string;
};
export type Candidate = { match: Match; score: number; group: string };
const weights: Record<string, number> = {
  title: 1.2, question: 1.3, usage: 1.2, alias: 1, meaning: 1, about: 0.9, values: 0.75,
  filter: 0.8, warning: 0.65, pending: 0.5, note: 0.6,
};
const identifier = /[a-z0-9_$.-]/i;
function contains(input: string, name: string) {
  if (name.length < 2) return false;
  let at = input.indexOf(name);
  while (at >= 0) {
    if ((!identifier.test(name[0]) || !identifier.test(input[at - 1] || "")) &&
        (!identifier.test(name.at(-1)!) || !identifier.test(input[at + name.length] || ""))) return true;
    at = input.indexOf(name, at + 1);
  }
  return false;
}

function exact(query: string, d: Document, tables: Set<string>) {
  if (["page", "case"].includes(d.location.type)) {
    if (contains(query, "page:" + definitionKey(d.location.id)) || query.includes("[[" + definitionKey(d.path) + "]]"))
      return { score: 110, field: "reference" };
  } else if (contains(query, definitionKey(d.path)) || query === definitionKey(d.path.replace(/^work\//, "")))
    return { score: 105, field: "path" };
  let best: { score: number; field: string; item?: Term } = { score: 0, field: "" };
  for (const item of d.keywords) {
    if (!["title", "table", "alias", "column"].includes(item.field)) continue;
    const name = definitionKey(item.text);
    let field = item.field;
    if (!contains(query, name)) {
      if (field !== "table" || !contains(query, name.split(".").at(-1)!)) continue;
      field = "short";
    }
    if (item.field !== "table" && tables.has(name)) continue;
    const score = field === "table" ? 100 : field === "column" ? 90 : field === "short" ? 85
      : (field === "alias" ? 70 : 75) + Math.min(8, name.length / 4);
    if (score > best.score || score === best.score && field === "column" && name.length > (best.item?.text.length ?? 0))
      best = { score, field, item };
  }
  return best;
}

/** Score each question separately. Neither repetition nor extra paraphrases accumulate votes. */
export function lexical(query: string, docs: Pick<Document, "keywords">[], minTerms = 2) {
  const wanted = queryTerms(query).filter(t => t.length > 1);
  const counts = new Map<string, number>();
  const bag = new Set(wanted);
  const inputs = docs.map(d => {
    const seen = new Set<string>();
    const fields = d.keywords.flatMap(item => {
      if (!weights[item.field]) return [];
      const ts = new Set(terms(item.text.slice(0, 1500)));
      const shared = [...ts].filter(t => bag.has(t));
      if (!shared.length) return [];
      for (const t of shared) seen.add(t);
      return [{ item, shared, length: ts.size }];
    });
    for (const t of seen) counts.set(t, (counts.get(t) ?? 0) + 1);
    return fields;
  });
  const idf = (t: string) => Math.log(1 + (docs.length + 1) / (1 + (counts.get(t) ?? 0)));
  return (i: number) => {
    let best: { score: number; item?: Term } = { score: 0 };
    for (const { item, shared, length } of inputs[i]) {
      if (shared.length < minTerms && wanted.length > 1 && item.text.length > 12) continue;
      const sum = shared.reduce((n, t) => n + idf(t), 0);
      const score = Math.min(60, weights[item.field] * sum / (1 + Math.log1p(length / 10)));
      if (score > best.score) best = { score, item };
    }
    return best;
  };
}

/** The entry points are leads. Never present examples or distinct aliases as verified answers. */
export function rank(query: string, docs: Document[], usage: boolean) {
  const input = query.normalize("NFKC").trim().toLowerCase().replace(/[`\x27"“”‘’「」《》]/g, "").replace(/\s*\.\s*/g, ".");
  const score = usage ? lexical(query, docs) : null;
  const tables = new Set(docs.flatMap(d => d.keywords.filter(k => k.field === "table").map(k => definitionKey(k.text))));
  const names = docs.map(doc => exact(input, doc, tables));
  const repeated = new Map<string, number>();
  if (usage) for (const name of names) {
    if (name.field !== "column" || !name.item) continue;
    const key = definitionKey(name.item.text);
    repeated.set(key, (repeated.get(key) ?? 0) + 1);
  }
  // A shared join key is a clue in a longer question. Let the remaining terms distinguish the
  // purpose. A literal lookup and a question naming the full table retain their original priority.
  const ambiguous = new Set([...repeated].filter(([key, count]) =>
    count > 1 && queryTerms(input.replaceAll(key, " ")).some(t => t.length > 1)).map(([key]) => key));
  const ranked: Candidate[] = [];
  for (const [i, doc] of docs.entries()) {
    const named = names[i];
    const meaning = score?.(i);
    const shared = named.field === "column" && named.item && ambiguous.has(definitionKey(named.item.text));
    const byPurpose = meaning?.item && (!named.score || shared);
    const item = byPurpose ? meaning.item : named.item;
    const matched = (byPurpose ? item?.field : named.field) as Match["matched"];
    if (!matched) continue;
    const line = item?.line;
    const hint = item && !["title", "table", "short"].includes(matched) ? item.text : usage
      ? doc.keywords.find(k => k.field === "usage")?.text || doc.keywords.find(k => k.field === "about")?.text : undefined;
    ranked.push({
      match: { ...doc.location, matched, ...(line && { from: line, to: line }),
        ...(doc.conflict || matched === "warning" ? { conflict: true } : {}), ...(hint && { hint }) },
      score: shared ? 1 + (meaning?.score ?? 0) : named.score + (meaning?.score ?? 0) * (named.score ? 0.01 : 1),
      group: definitionKey(doc.keywords.find(k => k.field === "usage")?.text ?? doc.location.title),
    });
  }
  return ranked;
}

/** Keep literal homonyms together. For broad queries allow different purposes before a second copy. */
export function ordered(ranked: Candidate[]) {
  const seen = new Set<string>(), groups = new Set<string>();
  const first: Match[] = [], rest: Match[] = [];
  for (const r of ranked.sort((a, b) => b.score - a.score || a.match.id.localeCompare(b.match.id, "en"))) {
    const key = ["case", "page"].includes(r.match.type) ? "page:" + r.match.id : "src:" + r.match.id;
    if (seen.has(key)) continue;
    seen.add(key);
    (r.score < 70 && groups.has(r.group) ? rest : first).push(r.match);
    groups.add(r.group);
  }
  return [...first, ...rest];
}

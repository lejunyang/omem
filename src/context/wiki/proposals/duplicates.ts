import type { App } from "../../../core/app.ts";
import { all, iterate } from "../../../core/db.ts";
import { localStamp } from "../../../core/util.ts";
import type { SearchResult } from "../../search/search-log.ts";
import { queryTerms, terms } from "../../search/tokenize.ts";
import { bigrams, bigramSimilarity, DEFAULT_DUPLICATE_THRESHOLD } from "../../shared/text-quality.ts";
import { duplicateBodyText, isWikiKnowledgePage, MIN_DUPLICATE_BODY_CHARS, normalizePageText } from "../checks.ts";
import { DEMAND_DAYS, matchedQueryWords } from "../distill/demand.ts";

type Query = { at: string; words: string[]; action: string };
type Usage = { opened: number; cited: number; queries: Query[] };
type Page = { id: string; slug: string; kind: string; title: string; body: string; asks: string; reads: number; created_at: string };
type Candidate = Page & { usage: Usage | undefined; uses: number };

function keepFirst(a: Candidate, b: Candidate) {
  return b.uses - a.uses || a.created_at.localeCompare(b.created_at) || a.slug.localeCompare(b.slug);
}

/** 只扫一遍检索记录。结果里的完整页面引用同时限定空间和路径。返回过但没打开的页也记在表里。 */
async function pageUsage(app: App, since: string, until: string) {
  const usage = new Map<string, Usage>();
  type Log = { at: string; query: string; results: string; opened: string; cited: string };
  for await (const row of iterate<Log>(app.db, `select at, query, results, opened, cited from search_log
    where purpose = 'answer' and at >= ? and at <= ? order by at desc, id`, since, until)) {
    const opened: string[] = JSON.parse(row.opened), cited: string[] = JSON.parse(row.cited);
    let words: string[] | undefined;
    for (const { kind, ref } of JSON.parse(row.results) as SearchResult[]) {
      if (kind !== "page") continue;
      const u: Usage = usage.get(ref) ?? { opened: 0, cited: 0, queries: [] };
      usage.set(ref, u);
      const read = opened.includes(ref), cite = cited.includes(ref);
      if (read) u.opened++;
      if (cite) u.cited++;
      if (read || cite) {
        words ??= queryTerms(row.query);
        u.queries.push({ at: row.at, words, action: read && cite ? "打开并引用" : read ? "打开" : "引用" });
      }
    }
  }
  return usage;
}

/** 相似度达到阈值时，最小的共同双字一定在两边的这段前缀里。只给这些候选算完整的相似度。 */
function* similarPairs(pages: Candidate[], field: "标题" | "正文") {
  type Entry = { page: Candidate; grams: Set<string> };
  const index = new Map<string, Entry[]>();
  for (const page of pages) {
    const text = field === "标题" ? normalizePageText(page.title) : duplicateBodyText(page.body);
    if (field === "正文" && text.length < MIN_DUPLICATE_BODY_CHARS) continue;
    const grams = bigrams(text);
    const prefix = [...grams].sort().slice(0, grams.size - Math.ceil(grams.size * DEFAULT_DUPLICATE_THRESHOLD) + 1);
    if (!grams.size) prefix.push("原文：" + page.title.trim());
    const entry = { page, grams }, candidates = new Set<Entry>();
    for (const key of prefix) {
      const bucket = index.get(key) ?? [];
      for (const other of bucket) candidates.add(other);
      bucket.push(entry);
      index.set(key, bucket);
    }
    for (const other of candidates) {
      if (Math.min(grams.size, other.grams.size) < Math.max(grams.size, other.grams.size) * DEFAULT_DUPLICATE_THRESHOLD) continue;
      const score = field === "标题" && page.title.trim() === other.page.title.trim() ? 1 : bigramSimilarity(grams, other.grams);
      if (score >= DEFAULT_DUPLICATE_THRESHOLD)
        yield { keep: other.page, merge: page, evidence: `${field}相似度 ${Math.round(score * 100)}%。` };
    }
  }
}

/** 提议的读者也能看到证据。用页面已有的问法和命中词数说明查询，保留提问人的隐私。 */
function* queryPairs(app: App, pages: Candidate[]) {
  const byWord = new Map<string, { page: Candidate; ask: string; words: Set<string> }[]>();
  for (const page of pages) {
    if (page.usage) continue;
    for (const ask of [page.title, ...JSON.parse(page.asks) as string[]]) {
      const item = { page, ask, words: new Set(terms(ask)) };
      for (const word of item.words) {
        const bucket = byWord.get(word) ?? [];
        bucket.push(item);
        byWord.set(word, bucket);
      }
    }
  }
  for (const used of pages) {
    const matches = new Map<Candidate, string[]>();
    for (const q of used.usage?.queries ?? []) {
      const matched = new Set<Candidate>();
      const questions = new Set(q.words.flatMap(word => byWord.get(word) ?? []));
      for (const { page, ask, words } of questions) {
        if (matched.has(page)) continue;
        const shared = matchedQueryWords(q.words, words);
        if (!shared) continue;
        matched.add(page);
        const lines = matches.get(page) ?? [];
        if (lines.length < 3) lines.push(`- ${localStamp(q.at, app.config.timezone)} 的查询有 ${shared.length}/${q.words.length} 个词出现在“${ask}”中，${q.action}了《${used.title}》。`);
        matches.set(page, lines);
      }
    }
    for (const [unseen, lines] of matches) {
      const [keep, merge] = [used, unseen].sort(keepFirst);
      yield { keep, merge, evidence: `近 ${DEMAND_DAYS} 天，检索从未返回《${unseen.title}》。\n${lines.join("\n")}\n\n` };
    }
  }
}

function headings(page: Page) {
  const body = page.body.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, "");
  const titles = new Set<string>();
  for (const [, level, heading] of body.matchAll(/^ {0,3}(#{1,6})[ \t]+(.+)$/gm)) {
    const title = heading.replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (level !== "#" || title !== page.title) titles.add(title);
  }
  return titles;
}

export async function pageDuplicates(app: App, at: number) {
  const since = new Date(at - DEMAND_DAYS * 86400_000).toISOString(), until = new Date(at).toISOString();
  const usage = await pageUsage(app, since, until);
  return async function* duplicatePairs(spaceId: string) {
    const pages = (await all<Page>(app.db, `select p.id, p.slug, p.kind, p.title, p.body, p.asks, p.created_at,
      coalesce((select sum(n) from page_reads r where r.space_id = p.space_id and r.slug = p.slug and day >= ? and day <= ?), 0) reads
      from pages p where p.space_id = ?`, since.slice(0, 10), until.slice(0, 10), spaceId))
      .filter(p => isWikiKnowledgePage(spaceId, p.slug, p.kind))
      .map(p => {
        const u = usage.get("page:" + p.id);
        // read_page 同时记在 page_reads 和 opened，同一次阅读只算一次。
        const reads = Math.max(p.reads, u?.opened ?? 0);
        return { ...p, reads, usage: u, uses: reads + (u?.cited ?? 0) };
      }).sort(keepFirst);
    for (const pairs of [similarPairs(pages, "标题"), similarPairs(pages, "正文"), queryPairs(app, pages)]) {
      for (const { keep, merge, evidence } of pairs) {
        const kept = headings(keep);
        const counts = (p: Candidate) => `[[${p.slug}]] 被读 ${p.reads} 次、被引用 ${p.usage?.cited ?? 0} 次`;
        const reason = `${evidence}近 ${DEMAND_DAYS} 天，${counts(keep)}，${counts(merge)}。` +
          (keep.uses === merge.uses ? "两页使用次数相同，保留较早建的页面。" : "");
        yield { keep: keep.slug, merge: merge.slug, keepTitle: keep.title, mergeTitle: merge.title, mergeCreatedAt: merge.created_at, reason,
          headings: [...headings(merge)].filter(h => !kept.has(h)) };
      }
    }
  };
}

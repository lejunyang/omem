import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { queryTerms, terms } from "../../search/tokenize.ts";

export const DEMAND_DAYS = 30;
const QUERY_COVERAGE = 0.6;
/** 只对上一两个词的多半只是提到同一个产品，不算问过这件事。 */
const SHARED_WORDS = 3;

/** 提名和重复页共用同一口径。查询中至少六成的词出现在主题或问法里。 */
export function matchedQueryWords(query: string[], words: Set<string>) {
  const shared = query.filter(word => words.has(word));
  if (shared.length / query.length >= QUERY_COVERAGE) return shared;
}

/** 近 30 天为了回答而做的一次查询，和那次运行所在的空间。 */
export type Question = { space: string | null; personal: boolean; words: string[] };

export async function questionsAsked(app: App, at: number): Promise<Question[]> {
  const rows = await all<{ space: string | null; kind: string | null; query: string }>(app.db,
    `select r.space_id space, p.kind, s.query from search_log s join runs r on r.id = s.run_id left join spaces p on p.id = r.space_id
     where s.purpose = 'answer' and s.at >= ? and s.at <= ?`, new Date(at - DEMAND_DAYS * 86400_000).toISOString(), new Date(at).toISOString());
  return rows.map(r => ({ space: r.space, personal: r.kind === "personal", words: queryTerms(r.query) }));
}

/** 这些查询里有没有问到这件事的。先按词把查询编好，再逐条提名看，不必每条都把所有查询走一遍。 */
export function askedAbout(questions: Question[]) {
  const byWord = new Map<string, number[]>();
  questions.forEach((q, i) => { for (const word of new Set(q.words)) byWord.set(word, [...(byWord.get(word) ?? []), i]); });
  const sizes = questions.map(q => new Set(q.words).size);
  return (text: string) => {
    const shared = new Map<number, number>();
    for (const word of new Set(terms(text))) for (const i of byWord.get(word) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
    return [...shared].some(([i, n]) => n >= SHARED_WORDS && n / sizes[i] >= QUERY_COVERAGE);
  };
}

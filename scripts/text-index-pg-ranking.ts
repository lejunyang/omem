/** Evaluation-only rank selection and exact pre-tokenized vectors with positions. */
import { registerHooks } from "node:module";
export type RankVariant = { function: "ts_rank" | "ts_rank_cd"; normalization: number };
export const rankVariants: RankVariant[] = [
  ...[0,1,2,8,32,33,34].map(normalization=>({function:"ts_rank" as const,normalization})),
  ...[0,1,2,34].map(normalization=>({function:"ts_rank_cd" as const,normalization})),
];
export const ranking = { variant: rankVariants[0] };
const experiment = globalThis as typeof globalThis & { textIndexExperimentRank?: () => string };
experiment.textIndexExperimentRank = () => `${ranking.variant.function}(cast(? as real[]),f.document,to_tsquery('simple', ?),${ranking.variant.normalization})`;
export const rankHooks = registerHooks({load(url,context,nextLoad) {
  const loaded = nextLoad(url,context);
  if (!url.endsWith("/src/search/postgres-text-index.ts")) return loaded;
  const marker = "ts_rank(cast(? as real[]),f.document,to_tsquery('simple', ?)) text_score";
  if (!String(loaded.source).includes(marker)) throw new Error("PG 排序入口已变化，更新评测钩子");
  return {...loaded,source:String(loaded.source).replace(marker,'${globalThis.textIndexExperimentRank()} text_score')};
}});
export function closeRankHooks() { rankHooks.deregister(); delete experiment.textIndexExperimentRank; }
/** Unlike array_to_tsvector, retain frequencies, A/D weights and ordered positions for rank_cd. */
export function directVector(title: string[], body: string[]): string {
  const lexemes = new Map<string,string[]>();
  [...title,...body].forEach((term,i)=>{
    const pos = `${Math.min(i+1,16383)}${i<title.length ? "A" : "D"}`;
    lexemes.set(term,[...(lexemes.get(term) ?? []),pos]);
  });
  return [...lexemes].map(([term,positions])=>"'"+term.replaceAll("\\","\\\\").replaceAll("'","''")+"':"+positions.join(",")).join(" ");
}

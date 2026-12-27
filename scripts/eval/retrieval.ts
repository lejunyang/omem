import type { App } from "../../src/core/app.ts";
import { all, one } from "../../src/core/db.ts";
import { sha256 } from "../../src/core/util.ts";
import { embeddingId, storedModel } from "../../src/context/search/vectors/embedding-index.ts";
import { embedPending } from "../../src/context/search/vectors/embeddings.ts";

export type Document = { id: string; text: string; title?: string };
export type Query = { id: string; text: string; rels: Record<string, number> };
export const titleOf = (d: Document) => d.title ?? d.text.slice(0, 40);

/** Validate before opening the library. In particular a blank value must not turn into zero. */
export function retrievalNumbers(args: readonly string[]) {
  const read = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const raw = args[i + 1]?.trim(), value = Number(raw);
    const weight = name === "--fts-weight";
    const valid = weight ? Number.isFinite(value) && value >= 0 : Number.isSafeInteger(value) && value > 0;
    if (!raw || !valid) throw new Error(`${name} 须为${weight ? "非负有限数" : "正整数"}。`);
    return value;
  };
  return { limitQ: read("--limit") ?? 100000, ftsWeight: read("--fts-weight"), rerankTop: read("--rerank-top"), rerankTokens: read("--rerank-tokens") };
}

/** Check the source rows themselves, including libraries made before this check existed. */
export async function checkedCorpus(app: App, docs: Document[]) {
  const rows = await all<{ id: string; uri: string; hash: string; title: string; kind: string; space_id: string; deleted_at: string | null }>(
    app.db, "select id, uri, hash, title, kind, space_id, deleted_at from sources");
  const expected = new Map(docs.map((d) => [d.id, d]));
  if (rows.length !== docs.length || rows.some((r) => {
    const d = expected.get(r.uri);
    return !d || r.kind !== "doc" || r.space_id !== "personal" || r.deleted_at !== null ||
      r.title !== titleOf(d) || r.hash !== sha256(d.text.replace(/\r\n?/g, "\n"));
  })) throw new Error("评测库与输入语料不一致或建库未完成，请用 --home 指定新的空目录。");
  return new Map(rows.map((r) => [r.id, r.uri]));
}

/** A zero batch also means a model failed or the writer refused to mix different embeddings. */
export async function fillVectors(app: App) {
  const current = await storedModel(app);
  if (current && current !== embeddingId(app.config)) throw new Error("评测库使用了不同的向量模型，请用原模型或用 --home 指定新的空目录。");
  let n = 0;
  for (;;) {
    const k = await embedPending(app, 64);
    if (!k) break;
    n += k;
    if (n % 1024 < k) console.error(`embedded ${n} chunks…`);
  }
  if (await one(app.db, "select 1 from chunks where embedding is null limit 1"))
    throw new Error("向量索引未完成，请检查模型是否可用，再用相同的 --home 继续。");
  return n;
}

export function judgedQueries(input: Query[]) {
  if (!input.length) throw new Error("评测问题集为空。");
  const queries = input.map((q) => ({ text: q.text, relevant: new Map(Object.entries(q.rels).filter(([, g]) => g > 0)) }))
    .filter((q) => q.relevant.size);
  if (!queries.length) throw new Error("评测问题都没有正例，无法计算召回率。");
  return queries;
}

const dcg = (grades: number[]) => grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);

export function scoreRanking(ranked: string[], relevant: ReadonlyMap<string, number>) {
  const top50 = [...new Set(ranked)].slice(0, 50), top10 = top50.slice(0, 10);
  const ideal = [...relevant.values()].sort((a, b) => b - a).slice(0, 10);
  const first = top10.findIndex((id) => relevant.has(id));
  return {
    ndcg: dcg(top10.map((id) => relevant.get(id) ?? 0)) / dcg(ideal),
    r10: top10.filter((id) => relevant.has(id)).length / relevant.size,
    r50: top50.filter((id) => relevant.has(id)).length / relevant.size,
    mrr: first < 0 ? 0 : 1 / (first + 1),
  };
}

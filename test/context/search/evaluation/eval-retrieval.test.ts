import { expect, it } from "vitest";
import { checkedCorpus, fillVectors, judgedQueries, retrievalNumbers, scoreRanking, titleOf } from "../../../../scripts/eval/retrieval.ts";
import { resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { embeddingId, storedModel } from "../../../../src/context/search/vectors/embedding-index.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { fakeEmbedder, testApp } from "../../../helpers.ts";

it.each(["--limit", "--fts-weight", "--rerank-top", "--rerank-tokens"])("rejects a missing or invalid %s", (name) => {
  expect(() => retrievalNumbers([name])).toThrow(name);
  for (const value of ["--vector", " ", "typo", "NaN", "Infinity", "-1"]) {
    expect(() => retrievalNumbers([name, value])).toThrow(name);
  }
  if (name !== "--fts-weight") for (const value of ["0", "0.5", "1e30"]) {
    expect(() => retrievalNumbers([name, value])).toThrow(name);
  }
});

it("keeps defaults distinct from zero or fractional weights", () => {
  expect(retrievalNumbers([])).toEqual({ limitQ: 100000, ftsWeight: undefined, rerankTop: undefined, rerankTokens: undefined });
  expect(retrievalNumbers(["--fts-weight", "0"]).ftsWeight).toBe(0);
  expect(retrievalNumbers(["--limit", "50", "--fts-weight", "0.3", "--rerank-top", "20", "--rerank-tokens", "512"]))
    .toEqual({ limitQ: 50, ftsWeight: 0.3, rerankTop: 20, rerankTokens: 512 });
});

it("distinguishes an empty set, a query with no positives and a missed positive", () => {
  const ungraded = { id: "q1", text: "缺少证据", rels: { a: 0, b: -1 } };
  expect(() => judgedQueries([])).toThrow("问题集为空");
  expect(() => judgedQueries([ungraded])).toThrow("没有正例");
  const queries = judgedQueries([ungraded, { id: "q2", text: "报销", rels: { a: 1, b: 0 } }]);
  expect(queries).toHaveLength(1);
  expect(scoreRanking([], queries[0].relevant)).toEqual({ ndcg: 0, r10: 0, r50: 0, mrr: 0 });
});

it("counts documents once, discounts graded matches and cuts off at 10 and 50", () => {
  const gold = new Map([["a", 1], ["b", 2], ["c", 1]]);
  const others = Array.from({ length: 48 }, (_, i) => String(i));
  const score = scoreRanking(["0", "a", "a", ...others.slice(1), "b", "c"], gold);
  expect(score.ndcg).toBeCloseTo((1 / Math.log2(3)) / (3 + 1 / Math.log2(3) + 0.5));
  expect(score.r10).toBe(1 / 3);
  expect(score.r50).toBe(2 / 3);
  expect(score.mrr).toBe(0.5);
  expect(scoreRanking([...others.slice(0, 10), "a"], gold).mrr).toBe(0);
});

it("reuses only the same corpus and model, and fails before reporting incomplete vectors", async () => {
  const app = await testApp();
  try {
    const doc = { id: "a", text: "报销\r\n细则" };
    const { id } = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: doc.id, title: titleOf(doc), text: doc.text });
    const other = { ...doc, id: "b" };
    const revised = { ...doc, title: titleOf(doc), text: "正文已改" };
    for (const docs of [[other], [{ ...doc, title: "新标题" }], [revised], [doc, other]]) {
      await expect(checkedCorpus(app, docs)).rejects.toThrow("--home");
    }
    expect(await checkedCorpus(app, [doc])).toEqual(new Map([[id, doc.id]]));

    app.config.embeddings.provider = "local";
    setEmbedderForTests(null);
    await expect(fillVectors(app)).rejects.toThrow("向量索引未完成");
    const model = embeddingId(app.config)!;
    setEmbedderForTests(fakeEmbedder(model));
    expect(await fillVectors(app)).toBeGreaterThan(0);
    expect(await fillVectors(app)).toBe(0);
    app.config.embeddings.model = "other";
    await expect(fillVectors(app)).rejects.toThrow("不同的向量模型");
    expect(await storedModel(app)).toBe(model);
  } finally {
    resetEmbedder();
    app.db.close();
  }
});

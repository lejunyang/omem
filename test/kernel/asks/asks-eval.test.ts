import { expect, it } from "vitest";
import { evaluateAsks } from "../../../scripts/eval/asks.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { testApp } from "../../helpers.ts";

it("recalls every paraphrase in the synthetic fixture while preserving title retrieval", async () => {
  const app = await testApp();
  try {
    const { before, after } = await evaluateAsks(app);
    expect(app.config.embeddings.provider).toBe("none");
    expect(app.config.rerank.enabled).toBe(false);
    expect(before.paraphrase.queries).toBe(24);
    expect(after.paraphrase.queries).toBe(24);
    const missed = after.paraphrase.rows.filter(row => !row.rank).map(row => row.query);
    expect(after.paraphrase["Recall@10"], `未召回的问法：${missed.join("；")}`).toBe(100);
    expect(after.paraphrase["Recall@10"]).toBeGreaterThan(before.paraphrase["Recall@10"]);
    expect(after.paraphrase["nDCG@10"]).toBeGreaterThan(before.paraphrase["nDCG@10"]);

    expect(before.title.queries).toBe(12);
    expect(after.title.queries).toBe(12);
    expect(before.title["Recall@10"]).toBe(100);
    for (const metric of ["Recall@10", "nDCG@10", "MRR@10"] as const) {
      expect(after.title[metric], metric).toBe(before.title[metric]);
    }
    expect(after.title.rows.map(row => [row.query, row.relevant, row.rank]))
      .toEqual(before.title.rows.map(row => [row.query, row.relevant, row.rank]));
  } finally {
    closeReadProcess(app);
    app.db.close();
  }
});

import { describe, it, expect } from "vitest";
import { sample, queryLexemes, audit, UTF8_LOCALE } from "../../../../scripts/text-index-pg-token-audit.ts";
import { textPostgresSkipReason } from "../../../../scripts/text-index-pg-experiment.ts";

describe("public token audit", () => {
  it("samples reproducibly without replacement", () => {
    const rows = Array.from({length:300},(_,i)=>i);
    expect(sample(rows,200)).toEqual(sample(rows,200));
    expect(new Set(sample(rows,200)).size).toBe(200);
    expect(sample(rows,200,8)).not.toEqual(sample(rows,200));
    expect(rows[0]).toBe(0);
  });
  it("reads quoted query lexemes including escaped punctuation", () => {
    expect(queryLexemes("'订单' | 'can''t' | 'a\\\\b'")).toEqual(["订单","can't","a\\b"]);
  });
  it.skipIf(!!textPostgresSkipReason())("audits the complete vector and query in three databases", async () => {
    const result = await audit([{id:"doc-a",text:"订单退款 ① 项目A"}], [{id:"doc-a",text:"订单退款"}]);
    expect(result.results).toHaveLength(3);
    const c = result.results.find(r=>r.locale==="C")!;
    expect(c.settings.encoding).toBe("UTF8");
    expect(c.documents.positionDifferences).toBe(0);
    expect(c.queries.queryLost).toBe(0);
    expect(c.queries.querySplit).toBe(0);
    expect(result.results.find(r=>r.locale===UTF8_LOCALE)!.documents.lost).toBe(1);
    expect(result.needsDirect).toBe(true);
  },60000);
});

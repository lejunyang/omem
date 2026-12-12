import { expect, it } from "vitest";
import { selectTextRanking, type TextRankingConfig } from "../../../../src/context/search/postgres/postgres-text-ranking.ts";
import { databaseSchema, postgresOptions } from "../../../../src/kernel/db/sql-driver/config.ts";
const cases = [160016,170012,180001].flatMap(serverVersion => [false,true].flatMap(extensionUsable =>
  [false,true].flatMap(slowQueriesResolved => [false,true].flatMap(vectorEnabled =>
    (["auto","ts_rank","bm25","pg_textsearch"] as TextRankingConfig[]).map(configured => ({ serverVersion,extensionUsable,slowQueriesResolved,vectorEnabled,configured }))))));
it.each(cases)("selects ranking for %j", facts => {
  const result = selectTextRanking(facts);
  const canUseExtension = facts.serverVersion >= 170000 && facts.extensionUsable;
  if (facts.configured === "ts_rank" || facts.configured === "bm25") {
    expect(result.ranking).toBe(facts.configured); expect(result.fallback).toBeUndefined();
  } else if (facts.configured === "pg_textsearch" && canUseExtension) {
    expect(result.ranking).toBe("pg_textsearch"); expect(result.fallback).toBeUndefined();
  } else {
    expect(result.ranking).toBe(canUseExtension && facts.slowQueriesResolved ? "pg_textsearch" : facts.vectorEnabled ? "ts_rank" : "bm25");
    if (facts.configured === "pg_textsearch") expect(result.fallback).toEqual({ requested: "pg_textsearch", reason: expect.any(String) });
    else expect(result.fallback).toBeUndefined();
  }
  expect(result.reason.length).toBeGreaterThan(8);
});
it("defaults ranking to auto and strips it from transport options", () => {
  const config=databaseSchema.parse({backend:"postgres",postgres:{}});
  expect(config.postgres?.textRanking).toBe("auto");
  const options=postgresOptions(config,".",{OMEM_POSTGRES_PASSWORD:"fixture"});
  expect(options.connection).not.toHaveProperty("textRanking");
  expect(options.connection.password).toBe("fixture");
  expect(()=>databaseSchema.parse({postgres:{textRanking:"unknown"}})).toThrow();
});

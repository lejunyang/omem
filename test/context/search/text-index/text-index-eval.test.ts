import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { directVector, closeRankHooks } from "../../../../scripts/text-index-pg-ranking.ts";
import { textPostgresSkipReason } from "../../../../scripts/text-index-pg-experiment.ts";
closeRankHooks();

describe("ranking measurement", () => {
  it("intercepts the real search and ranking modules before loading the experiment", () => {
    // Node's loader hooks must run before the application is imported, outside Vitest's module graph.
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { hookedModules } from "./scripts/text-index-eval-hook.ts";
      import * as rank from "./scripts/text-index-pg-ranking.ts";
      await import("./scripts/text-index-pg-experiment.ts");
      await import("./src/context/search/search.ts");
      assert.equal(hookedModules.size, 2);
      assert.equal(rank.rankHooked, true);
    `], { stdio: "pipe" });
  }, 30_000);
  it("retains token frequency, positions, field weights and quote escaping", () => {
    expect(directVector(["订单"],["退款","订单","can’t"])) .toBe("'订单':1A,3D '退款':2D 'can’t':4D");
    expect(directVector(["a'b"],["a\\b"])) .toBe("'a''b':1A 'a\\\\b':2D");
    expect(directVector([],[])).toBe("");
  });
  it.skipIf(!!textPostgresSkipReason())("runs all variants through the hooks and records an unavailable local vector model", () => {
    const dir=mkdtempSync(join(tmpdir(),"omem-rank-test-"));
    try {
      const corpus=join(dir,"corpus.jsonl"),queries=join(dir,"queries.jsonl"),output=join(dir,"result.json"),tokens=join(dir,"tokens.json");
      writeFileSync(corpus,[{id:"a",text:"订单退款"},{id:"b",text:"退款 ".repeat(30)},{id:"c",text:"订单状态"}].map(r=>JSON.stringify(r)).join("\n"));
      writeFileSync(queries,JSON.stringify({id:"q",text:"订单退款",rels:{a:1}}));
      writeFileSync(tokens,JSON.stringify({needsDirect:true}));
      const model=join(dir,"model"); mkdirSync(model);
      execFileSync(process.execPath,[resolve("scripts/eval-text-index-postgres.ts"),corpus,queries,"--home",join(dir,"home"),"--postgres","--rank-sweep","--token-audit",tokens,"--vector","--model",model,"--output",output],{encoding:"utf8",timeout:45000,stdio:"pipe"});
      const result=JSON.parse(readFileSync(output,"utf8"));
      expect(result.postgres).toHaveLength(13);
      expect(result.postgres.every((r: { matchingSetsSame: boolean })=>r.matchingSetsSame)).toBe(true);
      const control=result.postgres[0],bounded=result.postgres.find((r:{function:string;normalization:number})=>r.function==="ts_rank"&&r.normalization===32);
      expect(bounded.perQuery[0].ranked).toEqual(control.perQuery[0].ranked);
      expect(result.postgres.filter((r: {storage:string})=>r.storage==="direct")).toHaveLength(2);
      expect(result.sqlite[0].ndcg10).toBe(100);
      expect(result.vectorBuild.pending).toBe(3);
      expect(result.vectorBuild.error).toBeTruthy();
      expect(result.sqliteVector).toBeUndefined();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  },50000);
});

import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { searchLatency, searchStage } from "../../../src/context/search/trace.ts";
import * as searches from "../../../src/context/search/search.ts";
import { mergeSources } from "../../../src/context/sources/links/duplicates.ts";
import { collectCase, resolveSet } from "../../../src/loops/improve/evals/cases.ts";
import { evalRetrieval } from "../../../src/loops/improve/evals/retrieval.ts";
import { getEval, startEval } from "../../../src/loops/improve/evals/run.ts";
import { at, oldSource, pastAsk, testApp } from "./eval-fixture.ts";

it("重复点名的题只算一次，评测详情用同一批结果计算进度和摘要", async () => {
  const app = await testApp();
  app.config.agents.profiles = [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60000 }];
  app.config.agents.default = "fake";
  app.config.agents.roles["eval-judge"] = "fake";
  const answer = await pastAsk(app, "项目 A 哪天上线", "还没确定。");
  const c = await collectCase(app, answer.runId, { userId: "owner", by: "owner" });
  const request = { userId: "owner", caseIds: [c.id, c.id] };
  expect((await resolveSet(app, request.caseIds.join(","), "owner")).map(x => x.id)).toEqual([c.id]);
  expect(await evalRetrieval(app, request)).toMatchObject({ cases: 0, withoutEvidence: 1 });
  const job = await startEval(app, { ...request, configs: [{ label: "对照" }] });
  expect(job.cases).toBe(1);
  // 重启时遇到旧版存下的重复题号，也只显示一次。
  await db.run(app.db, "update eval_runs set case_ids=? where id=?", JSON.stringify(request.caseIds), job.id);
  await db.run(app.db, "insert into eval_results(id,eval_run_id,case_id,config,status,health,score,at) values('result',?,?,'A','done','stable',1,?)", job.id, c.id, at(0));
  const queried = vi.spyOn(db, "all");
  const counted = vi.spyOn(db, "one");
  try {
    const live = await getEval(app, job.id, "owner");
    expect(live).toMatchObject({ cases: 1, progress: 1, summary: { cases: 1, configs: [{ scored: 1, mean: 1 }] } });
    expect(live.rows.map(r => r.caseId)).toEqual([c.id]);
    for (const table of ["eval_results", "eval_pairs"]) expect(queried.mock.calls.filter(([, sql]) => sql.includes("from " + table))).toHaveLength(1);
    expect(counted.mock.calls.some(([, sql]) => sql.includes("from eval_results"))).toBe(false);
  } finally { queried.mockRestore(); counted.mockRestore(); }
});

it("收题后合并了重复材料，检索评测仍认得旧引用，分母按合并后的材料计", async () => {
  const app = await testApp();
  const text = "项目 A 退款流程\n提交申请时要附上订单号。";
  const old = await oldSource(app, "old", "旧版退款流程", text);
  const kept = await oldSource(app, "kept", "退款流程", text);
  const collect = async (answer: string) => {
    const ask = await pastAsk(app, "退款要附什么", answer);
    return collectCase(app, ask.runId, { scope: "turn", userId: "owner", by: "owner" });
  };
  const first = await collect(`[要求](src:${old}#L2)`);
  const both = await collect(`[步骤](src:${kept}#L1) [要求](src:${old}#L2)`);
  expect(first.materials.gold.sources.map(s => s.id)).toEqual([old]);
  expect(both.materials.gold.sources).toHaveLength(2);
  await db.tx(app.db, () => mergeSources(app, old, kept, "重复材料"));
  const search = vi.spyOn(searches, "search").mockResolvedValue([{
    type: "chunk", id: "example", spaceId: "personal", sourceId: kept, title: "退款流程", path: "", lineStart: 2, lineEnd: 2, snippet: "", score: 1, via: [],
  }]);
  const queried = vi.spyOn(db, "all");
  try {
    const report = await evalRetrieval(app, { userId: "owner", caseIds: [first.id, both.id] });
    expect(report).toMatchObject({ cases: 2, recall10: 1, recall50: 1, ndcg10: 1, mrr10: 1 });
    expect(report.rows.map(r => [r.gold, r.found10])).toEqual([[1, 1], [1, 1]]);
    expect(queried.mock.calls.filter(([, sql]) => sql.includes("source_aliases"))).toHaveLength(2);
    search.mockResolvedValue([]);
    const missing = await evalRetrieval(app, { userId: "owner", caseIds: [first.id] });
    expect(missing.rows[0].missed).toEqual(["旧版退款流程"]);
  } finally { search.mockRestore(); queried.mockRestore(); }
});

it("检索计分保留旧的首次材料名次，另找第一处正确行段。部分取数、缺记录、异常均不算漏搜", async () => {
  const app = await testApp();
  const id = await oldSource(app, "ref", "退货流程", "提交申请。\n包装好商品。\n附上小票。");
  const ask = await pastAsk(app, "退货附件", `[原文](src:${id}#L3)`);
  const c = await collectCase(app, ask.runId, { scope: "turn", userId: "owner", by: "owner" });
  const request = { userId: "owner", caseIds: [c.id] };
  const hit = (line: number): searches.Hit => ({
    type: "chunk", id: String(line), sourceId: id, lineStart: line, lineEnd: line, spaceId: "personal", title: "退货流程", path: "", snippet: "", score: 1, via: [],
  });
  const before = searchLatency(app).length;
  const search = vi.spyOn(searches, "search").mockResolvedValue([hit(1), hit(3)]);
  try {
    const report = await evalRetrieval(app, { ...request, routes: { uses: true } });
    expect(search).toHaveBeenCalledWith(app, c.question, expect.objectContaining({
      userId: "owner", entries: true, record: false, countNotes: false, routes: { uses: false, findings: false },
    }));
    expect(report).toMatchObject({ total: 1, cases: 1, complete10: 1, rows: [{ firstAt: 1, firstStrictAt: 2, strict10: 1, found10: 1 }] });
    expect(report.ndcg10).toBeCloseTo(1 / 3);
    search.mockResolvedValueOnce([hit(1)]);
    expect(await evalRetrieval(app, request)).toMatchObject({ recall10: 1, strictRecall10: 0, rows: [{ firstStrictAt: null }] });
    search.mockResolvedValueOnce([]);
    expect(await evalRetrieval(app, request)).toMatchObject({ cases: 1, empty: 1, recall10: 0, skipped: [] });
    for (const reason of ["timeout", "partial"]) {
      search.mockImplementationOnce(async () => {
        await searchStage("fts", async () => { throw Object.assign(new Error("私有查询"), { name: reason === "timeout" ? "SearchTimeout" : "Error" }); }).catch(() => {});
        return [hit(3)];
      });
      expect(await evalRetrieval(app, request)).toMatchObject({ cases: 0, empty: 0, skipped: [{ reason, stages: ["fts"] }] });
    }
    search.mockRejectedValueOnce(new Error("私有查询"));
    const failed = await evalRetrieval(app, request);
    expect(failed).toMatchObject({ total: 1, cases: 0, skipped: [{ reason: "error" }] });
    expect(JSON.stringify(failed)).not.toContain("私有查询");
    expect(await evalRetrieval(app, { ...request, experience: true })).toMatchObject({ cases: 0, skipped: [{ reason: "history" }] });
    expect(await evalRetrieval(app, { ...request, caseIds: [] })).toMatchObject({ total: 0 });
    expect(searchLatency(app)).toHaveLength(before);
    expect(await db.one(app.db, "select count(*) n from search_uses")).toEqual({ n: 0 });
  } finally { search.mockRestore(); }
});

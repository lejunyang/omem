import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { collectCase, resolveSet } from "../../../src/loops/improve/evals/cases.ts";
import { evalRetrieval } from "../../../src/loops/improve/evals/retrieval.ts";
import { getEval, startEval } from "../../../src/loops/improve/evals/run.ts";
import { at, pastAsk, testApp } from "./eval-fixture.ts";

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

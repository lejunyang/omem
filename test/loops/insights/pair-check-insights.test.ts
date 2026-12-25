import { afterAll, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { pairingInsights, pairingSql } from "../../../src/loops/insights/pairing.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { answerNote } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { PAIR_LABELS } from "../../../src/loops/chat/pair/pair-labels.ts";
import { testApp } from "../../helpers.ts";
import { sqlitePlan } from "../../db-backends.ts";

const app = await testApp(), from = "2026-12-01T00:00:00.000Z", to = "2026-12-02T00:00:00.000Z", at = "2026-12-01T12:00:00.000Z";
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); closeReadProcess(app); app.db.close(); });
for (let i = 1; i <= 4; i++) {
  await run(app.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output) values(?,'ask','done','测试',?,'personal','{}',?)",
    `w${i}`, at, JSON.stringify({ personalTurn: true, pairing: { checked: true, gaps: i === 1 ? 0 : 1, checkChanged: i === 2 } }));
  await run(app.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values(?,'pair-check',?,'检查',?,'personal',?,?,?)",
    `c${i}`, i === 4 ? "failed" : "done", at, JSON.stringify({ deliver: i === 2 || i === 3 ? "hold" : "followup" }),
    JSON.stringify({ pairing: { checkHoldMs: i === 2 ? 40 : i === 3 ? 20 : 0 } }), `w${i}`);
  if (i === 4) continue;
  for (let item = 1; item <= 5; item++) {
    const gap = i === 2 && (item === 2 || item === 3) || i === 3 && item === 1;
    await run(app.db, "insert into pair_checks(id,at,run_id,check_run_id,conversation_id,item,result,gap,basis,severity,state,changed) values(?,?,?,?,'chat',?,?,?,?,?,?,?)",
      `g${i}-${item}`, at, `w${i}`, `c${i}`, item, gap ? "no" : "yes", gap ? "缺口" : "", gap ? "提问" : "",
      gap ? item === 3 ? "minor" : "must" : null, gap ? "delivered" : "passed", gap ? i === 2 ? 1 : 0 : null);
  }
}
for (const [seq, data] of [[1, { input: 100, output: 10 }], [2, { input: 200, output: 20, cached: 10 }], [3, { contextWindow: 1000 }]] as const)
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('c2',?,?,'usage',?)", seq, at, JSON.stringify(data));
await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('c3',1,?,'usage',?)", at, JSON.stringify({ input: 10 }));

it("counts completed checks, passes, checklist gaps, must share, actual revisions, hold and usage", async () => {
  const { checks } = await pairingInsights(app, from, to);
  expect(checks).toMatchObject({ rounds: 4, completed: 3, passed: 1, passRate: 1 / 3,
    gaps: 3, must: 2, mustShare: 2 / 3, revised: 2, changed: 1, changeRate: 0.5 });
  expect(checks.byItem[1]).toEqual({ count: 1, share: 1 / 3 });
  expect(checks.byItem[4]).toEqual({ count: 0, share: 0 });
  expect(checks.hold).toEqual({ rounds: 2, medianMs: 30, maxMs: 40 });
  expect(checks.usage).toEqual({ input: 200, output: 20, cached: 10, reported: 1, missing: 3 });
  // SQLite's plan. PostgreSQL cannot plan pairingSql yet (42883, report class H); its index check comes with that fix.
  const plan = (await sqlitePlan(app.db, pairingSql, from, to))?.join("\n");
  if (plan) for (const index of ["runs_insights", "runs_parent", "pair_checks_check", "progress_tokens"]) expect(plan).toContain(index);
});
it.each([["failed", 5], ["cancelled", 5], ["running", 5], ["done", 4], ["done", 5]] as const)(
  "only completes successful checks with a full checklist: %s with %s items", async (status, items) => {
    const sample = await testApp();
    try {
      await run(sample.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output) values('turn','ask','done','测试',?,'personal','{}',?)",
        at, JSON.stringify({ personalTurn: true }));
      await run(sample.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values('check','pair-check','running','检查',?,'personal','{}','{}','turn')", at);
      for (let item = 1; item <= items; item++) await run(sample.db,
        "insert into pair_checks(id,at,run_id,check_run_id,conversation_id,item,result,gap,basis,state) values(?,?,'turn','check','chat',?,'yes','','','passed')",
        `item${item}`, at, item);
      await run(sample.db, "insert into run_events(run_id,seq,at,type,data) values('check',1,?,'usage',?)", at, JSON.stringify({ input: 30, output: 3 }));
      await run(sample.db, "update runs set status=? where id='check'", status);
      const { checks } = await pairingInsights(sample, from, to);
      const completed = status === "done" && items === 5 ? 1 : 0;
      expect(checks).toMatchObject({ rounds: 1, completed, passed: completed, passRate: completed ? 1 : null });
      expect(checks.usage).toEqual({ input: 30, output: 3, cached: null, reported: 1, missing: 0 });
    } finally { closeReadProcess(sample); sample.db.close(); }
  });
it("empty windows have no percentages and do not treat missing checks as passed", async () => {
  const { checks } = await pairingInsights(app, to, "2026-12-03T00:00:00.000Z");
  expect(checks).toMatchObject({ rounds: 0, completed: 0, passRate: null, mustShare: null, changeRate: null });
  expect(checks.hold).toEqual({ rounds: 0, medianMs: null, maxMs: null });
});
it("statistics are owner-only and display names are shared without data", async () => {
  const result = await server.inject("/api/insights/pairing?from=2026-12-01&to=2026-12-01");
  expect(result.statusCode).toBe(200); expect(result.json().checks.rounds).toBe(4);
  const user = await createUser(app, { id: "reader", name: "小林" }), headers = { authorization: `Bearer ${await createApiToken(app, user.id)}` };
  expect((await server.inject({ url: "/api/insights/pairing", headers })).statusCode).toBe(403);
  const display = await server.inject({ url: "/api/pairing/display", headers });
  expect(display.statusCode).toBe(200); expect(display.json().labels.name).toBe(PAIR_LABELS.name);
  expect(display.json()).not.toHaveProperty("checks");
});
it("Feishu footers combine scout and checker names from the shared module", async () => {
  expect(await answerNote(app, "w1")).toContain("复核：通过");
  expect(await answerNote(app, "w2")).toContain("复核出 1 处，已补");
  expect(await answerNote(app, "w3")).toContain("复核出 1 处");
});

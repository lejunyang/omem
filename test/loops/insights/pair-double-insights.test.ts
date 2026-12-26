import { afterAll, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { pairingInsights, pairingSql } from "../../../src/loops/insights/pairing.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createUser, createApiToken } from "../../../src/core/users.ts";
import { answerNote } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { pairMergeSchema, addPairMerge, bindPairMerge, prunePairDoubles } from "../../../src/loops/chat/pair/pair-doubles.ts";
import { testApp } from "../../helpers.ts";
import { sqlitePlan } from "../../db-backends.ts";
const app = await testApp(), at = "2026-12-01T12:00:00.000Z", from = "2026-12-01T00:00:00.000Z", to = "2026-12-02T00:00:00.000Z";
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); closeReadProcess(app); app.db.close(); });
const seed = (id: string, kind: string, output: object, parent: string | null = null, input = {}) => run(app.db,
  "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values(?,?,'done','测试',?,'personal',?,?,?)", id, kind, at, JSON.stringify(input), JSON.stringify(output), parent);
const states = [
  { result: "merged", reason: null, waitMs: 10, summary: { agreed: 2, oneSided: 0, conflicts: 0, resolved: 0, unresolved: 0 } },
  { result: "merged", reason: null, waitMs: 30, summary: { agreed: 1, oneSided: 1, conflicts: 2, resolved: 2, unresolved: 1 } },
  { result: "merged", reason: null, waitMs: 50, summary: null },
  { result: "first", reason: "quota", waitMs: null, summary: null },
  { result: "first", reason: "second-failed", waitMs: 70, summary: null },
];
for (const [i, double] of states.entries()) {
  await seed(`d${i}`, "ask", { personalTurn: true, pairing: { double } });
  if (i === 3) continue;
  await seed(`s${i}`, "pair-second", {}, `d${i}`);
  if (i !== 4) await seed(`m${i}`, "pair-followup", {}, `d${i}`, { pairMerge: true });
}
for (const [seq, data] of [[1, { input: 100, output: 10 }], [2, { input: 200, output: 20, cached: 10 }], [3, { contextWindow: 1000 }]] as const)
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('s1',?,?,'usage',?)", seq, at, JSON.stringify(data));
await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('m1',1,?,'usage',?)", at, JSON.stringify({ input: 50, output: 5 }));
await seed("unpaired", "ask", { personalTurn: true }); await seed("not-double-merge", "pair-followup", {}, "unpaired");
it("reports success, conflicts, unresolved counts, fallbacks, wait and separate complete usage", async () => {
  const { doubles } = await pairingInsights(app, from, to);
  expect(doubles).toMatchObject({ rounds: 5, merged: 3, mergeRate: 0.6, summarized: 2, missingSummary: 1, conflicted: 1, conflictRate: 0.5, unresolved: 1, fallbacks: 2, reasons: { quota: 1, "second-failed": 1 }, wait: { medianMs: 40, maxMs: 70 } });
  expect(doubles.usage.second).toEqual({ input: 200, output: 20, cached: 10, reported: 1, missing: 3 });
  expect(doubles.usage.merge).toEqual({ input: 50, output: 5, cached: null, reported: 1, missing: 2 });
  // SQLite's plan. PostgreSQL cannot plan pairingSql yet (42883, report class H); its index check comes with that fix.
  const plan = (await sqlitePlan(app.db, pairingSql, from, to))?.join("\n");
  if (plan) for (const index of ["runs_insights", "runs_parent", "progress_tokens"]) expect(plan).toContain(index);
  const empty = (await pairingInsights(app, to, "2026-12-03T00:00:00.000Z")).doubles;
  expect(empty).toMatchObject({ rounds: 0, mergeRate: null, conflictRate: null, wait: { medianMs: null, maxMs: null } });
});
it("uses the existing owner-only endpoint and shared footer", async () => {
  expect((await server.inject("/api/insights/pairing?from=2026-12-01&to=2026-12-01")).json().doubles.rounds).toBe(5);
  const member = await createUser(app, { id: "double-reader", name: "小林" });
  expect((await server.inject({ url: "/api/insights/pairing", headers: { authorization: `Bearer ${await createApiToken(app, member.id)}` } })).statusCode).toBe(403);
  expect(await answerNote(app, "d0")).toContain("双答：两个回答一致"); expect(await answerNote(app, "d1")).toContain("1 处请你定");
});
it("summary is one hand-in bound to the merge run and caller, with indexed 90-day cleanup", async () => {
  const summary = { agreed: 1, oneSided: 0, conflicts: 2, resolved: 1, unresolved: 1 };
  expect(pairMergeSchema.safeParse({ ...summary, unresolved: 2 }).success).toBe(false);
  await expect(() => addPairMerge({ app, runId: "m1", userId: "owner" }, summary)).rejects.toThrow("只有本轮");
  await run(app.db, "insert into pair_doubles(run_id,at,conversation_id,merge_run_id,result) values('summary',?,'chat','merge','running')", at);
  const unbind = bindPairMerge(app, "merge", "summary", "owner");
  try {
    await expect(() => addPairMerge({ app, runId: "merge", userId: "member" }, summary)).rejects.toThrow("只有本轮");
    expect(await addPairMerge({ app, runId: "merge", userId: "owner" }, summary)).toContain("已记录");
    await expect(() => addPairMerge({ app, runId: "merge", userId: "owner" }, summary)).rejects.toThrow("已交摘要");
  } finally { unbind(); }
  expect(await prunePairDoubles(app, Date.parse(at) + 91 * 86400_000)).toBe(1);
});

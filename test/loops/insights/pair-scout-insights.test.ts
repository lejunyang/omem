import { afterAll, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { pairingInsights, pairingSql } from "../../../src/loops/insights/pairing.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { answerNote } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { testApp } from "../../helpers.ts";
import { sqlitePlan } from "../../db-backends.ts";

const app = await testApp();
const from = "2026-12-01T00:00:00.000Z", to = "2026-12-02T00:00:00.000Z", at = "2026-12-01T12:00:00.000Z";
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); closeReadProcess(app); app.db.close(); });
async function seed(id: string, kind: string, input: object, output: object, parent: string | null = null) {
  await run(app.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values(?,?,'done','测试',?,'personal',?,?,?)", id, kind, at, JSON.stringify(input), JSON.stringify(output), parent);
}
await seed("a", "ask", {}, { personalTurn: true, pairing: { notes: 2, beforeAnswer: 1 } });
await seed("b", "ask", {}, { personalTurn: true });
await seed("c", "ask", {}, { personalTurn: true });
await seed("d", "ask", {}, { personalTurn: true });
await seed("wake", "ask", { wake: {} }, { personalTurn: true });
await seed("guest", "guest", {}, { personalTurn: true });
await seed("s1", "pair-scout", { deliver: "hold" }, { pairing: { holdMs: 10 } }, "a");
await seed("s2", "pair-scout", { deliver: "hold" }, { pairing: { holdMs: 30 } }, "b");
await seed("s3", "pair-scout", { deliver: "followup" }, { pairing: { holdMs: 0 } }, "c");
for (const [i, state] of ["delivered", "late", "seen", "dropped"].entries())
  await run(app.db, "insert into pair_notes(id,at,run_id,scout_run_id,conversation_id,ref,why,state,opened,cited,changed) values(?,?,'a','s1','chat',?,'规则',?,?,?,?)", `note-${i}`, at, `src:ref-${i}`, state, i === 0 ? 1 : 0, i === 0 ? 1 : 0, i === 0 ? 1 : 0);
for (const [seq, data] of [[1, { input: 100, output: 10 }], [2, { input: 150, output: 20, cached: 10 }], [3, { contextWindow: 1000 }]] as const)
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('s1',?,?,'usage',?)", seq, at, JSON.stringify(data));

it("counts paired and unpaired rounds, states, adoption, hold percentiles and reported usage", async () => {
  const r = await pairingInsights(app, from, to);
  expect(r.rounds).toEqual({ withPair: 3, withoutPair: 1 });
  expect(r.notes).toMatchObject({ total: 4, accepted: 2, adopted: 1, adoptionRate: 0.5 });
  for (const state of Object.values(r.notes.states)) expect(state).toEqual({ count: 1, share: 0.25 });
  expect(r.hold).toEqual({ rounds: 2, medianMs: 20, maxMs: 30 });
  expect(r.usage).toEqual({ input: 150, output: 20, cached: 10, reported: 1, missing: 2 });
  const empty = await pairingInsights(app, to, "2026-12-03T00:00:00.000Z");
  expect(empty.rounds).toEqual({ withPair: 0, withoutPair: 0 });
  expect(empty.notes.adoptionRate).toBeNull();
  expect(empty.hold.medianMs).toBeNull();
  // SQLite's plan. PostgreSQL cannot plan pairingSql yet (42883, report class H); its index check comes with that fix.
  const plan = (await sqlitePlan(app.db, pairingSql, from, to))?.join("\n");
  if (plan) for (const index of ["runs_insights", "runs_parent", "pair_notes_scout", "progress_tokens"]) expect(plan).toContain(index);
});
it("orders hold times as numbers whatever their number of digits", async () => {
  // As text 200 sorts before 9: the median would be 200 and the maximum "9".
  const day = "2026-12-05T12:00:00.000Z", insert = "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values(?,?,'done','测试',?,'personal',?,?,?)";
  for (const [n, holdMs] of [9, 10, 200].entries()) {
    await run(app.db, insert, `digits-${n}`, "ask", day, "{}", JSON.stringify({ personalTurn: true }), null);
    await run(app.db, insert, `digits-scout-${n}`, "pair-scout", day, JSON.stringify({ deliver: "hold" }), JSON.stringify({ pairing: { holdMs } }), `digits-${n}`);
  }
  expect((await pairingInsights(app, "2026-12-05T00:00:00.000Z", "2026-12-06T00:00:00.000Z")).hold).toEqual({ rounds: 3, medianMs: 10, maxMs: 200 });
});
it("serves the date-filtered endpoint only to the owner", async () => {
  const owner = await server.inject("/api/insights/pairing?from=2026-12-01&to=2026-12-01");
  expect(owner.statusCode).toBe(200);
  expect(owner.json().rounds).toEqual({ withPair: 3, withoutPair: 1 });
  const member = await createUser(app, { id: "reader", name: "小林" });
  const result = await server.inject({ url: "/api/insights/pairing", headers: { authorization: `Bearer ${await createApiToken(app, member.id)}` } });
  expect(result.statusCode).toBe(403);
  expect((await server.inject("/api/insights/pairing?from=not-a-date")).statusCode).toBe(400);
});
it("adds pairing counts to the existing Feishu answer footer", async () => {
  expect(await answerNote(app, "a")).toContain("Pair 提醒 2 条，回答前送到 1 条");
  expect(await answerNote(app, "d")).toBe("id d");
  expect(await answerNote(app, null)).toBeUndefined();
});

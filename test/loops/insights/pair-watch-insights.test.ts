import { prunePairNotes } from "../../../src/loops/chat/pair/pair-notes.ts";
import { afterAll, expect, it, vi } from "vitest";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";
import { sqlitePlan } from "../../db-backends.ts";
import { pairingInsights, pairingSql } from "../../../src/loops/insights/pairing.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { workSnapshot } from "../../../src/loops/chat/front-desk.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { pairingLine } from "../../../src/loops/chat/pair/pair-labels.ts";

const app = await testApp(), at = "2026-12-01T12:00:00.000Z", from = "2026-12-01T00:00:00.000Z", to = "2026-12-02T00:00:00.000Z";
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); closeReadProcess(app); app.db.close(); });
for (let n = 1; n <= 8; n++) await run(app.db,
  "insert into runs(id,kind,status,title,created_at,space_id,input,output) values(?,'ask','done','核对退款',?,'personal',?,?)",
  `work${n}`, at, n === 8 ? '{"wake":{}}' : '{}', '{"personalTurn":true}');
const seedLook = async (id: string, root: string, num: number, verdict: string | null, extra: { choice?: string; delivered?: boolean; skip?: string } = {}) => {
  const child = extra.skip ? null : `watch-${id}`;
  if (child) await run(app.db, "insert into runs(id,kind,status,title,created_at,space_id,input,output,parent_id) values(?,'pair-watch',?,'看进展',?,'personal','{}','{}',?)", child, verdict ? "done" : "failed", at, root);
  await run(app.db, "insert into pair_looks(id,at,run_id,look_no,watch_run_id,conversation_id,elapsed_ms,tool_calls,signals,verdict,text,suggestion,ask_id,owner_choice,delivered_at,skip_reason) values(?,?,?,?,?,'chat',300000,40,'[]',?,'进展结论','读原文',?,?,?,?)",
    id, at, root, num, child, verdict, verdict === "ask-owner" ? `ask-${id}` : null, extra.choice ?? null, extra.delivered ? at : null, extra.skip ?? null);
};
await seedLook("ok", "work1", 1, "ok"); await seedLook("nudge", "work1", 2, "nudge", { delivered: true });
await seedLook("continue", "work1", 3, "ask-owner", { choice: "continue" });
await seedLook("change", "work2", 1, "ask-owner", { choice: "suggestion", delivered: true });
await seedLook("stop", "work3", 1, "ask-owner", { choice: "stop" });
await seedLook("unanswered", "work4", 1, "ask-owner"); await seedLook("failed", "work5", 1, null);
await seedLook("no-ai", "work6", 1, null, { skip: "no-ai" }); await seedLook("capacity", "work6", 2, null, { skip: "capacity" }); await seedLook("quota", "work7", 1, null, { skip: "quota" });
await seedLook("wake", "work8", 1, "nudge", { delivered: true });
for (const [seq, data] of [[1, { input: 100, output: 10 }], [2, { input: 200, output: 20, cached: 50 }], [3, { contextWindow: 1000 }]] as const)
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('watch-nudge',?,?,'usage',?)", seq, at, JSON.stringify(data));
await run(app.db, "insert into run_events(run_id,seq,at,type,data) values('watch-failed',1,?,'usage',?)", at, JSON.stringify({ input: 30, output: 5 }));

it("aggregates rounds, verdicts, delivered suggestions, owner choices, skips and complete usage", async () => {
  const { looks } = await pairingInsights(app, from, to);
  expect(looks).toMatchObject({ rounds: 5, total: 7, averagePerRound: 1.4, nudges: 2, askedOwner: 4,
    skipped: { noAI: 1, capacity: 1, quota: 1 }, usage: { input: 230, output: 25, cached: 50, reported: 2, missing: 5 } });
  expect(looks.verdicts.ok).toEqual({ count: 1, share: 1 / 6 });
  expect(looks.verdicts["ask-owner"]).toEqual({ count: 4, share: 4 / 6 });
  for (const choice of Object.values(looks.ownerChoices)) expect(choice).toEqual({ count: 1, share: 0.25 });
  // SQLite's plan. PostgreSQL cannot plan pairingSql yet (42883, report class H); its index check comes with that fix.
  const plan = (await sqlitePlan(app.db, pairingSql, from, to))?.join("\n");
  if (plan) {
    for (const index of ["runs_insights", "runs_parent", "sqlite_autoindex_pair_looks", "progress_tokens"]) expect(plan).toContain(index);
    expect(plan).not.toMatch(/SCAN (l|pair_looks)\b/);
  }
});
it("empty windows use null proportions and insights remain owner-only", async () => {
  const { looks } = await pairingInsights(app, to, "2026-12-03T00:00:00.000Z");
  expect(looks).toMatchObject({ rounds: 0, total: 0, averagePerRound: null, nudges: 0, askedOwner: 0 });
  expect(looks.verdicts.ok.share).toBeNull(); expect(looks.ownerChoices.continue.share).toBeNull();
  expect((await server.inject("/api/insights/pairing?from=2026-12-01&to=2026-12-01")).json().looks.total).toBe(7);
  const member = await createUser(app, { id: "reader", name: "小林" });
  expect((await server.inject({ url: "/api/insights/pairing", headers: { authorization: `Bearer ${await createApiToken(app, member.id)}` } })).statusCode).toBe(403);
});
it("front desk includes only the latest verdict, and does not query looks on an unpaired round", async () => {
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const msg = await addMessage(app, thread.id, "user", "核对项目 A 的退款", null, { userId: "owner" });
  const work = await createRun(app, { userId: "owner", kind: "ask", title: "核对退款", lane: thread.id, input: { messageIds: [msg] } });
  const prepare = vi.spyOn(app.db, "prepare");
  try {
    await workSnapshot(app, thread.id, work, { user: "owner" });
    expect(prepare.mock.calls.some(c => String(c[0]).includes("pair_looks"))).toBe(false);
    await seedLook("front-one", work.id, 1, "nudge"); await seedLook("front-two", work.id, 2, "ok");
    await run(app.db, "update pair_looks set text='仍在逐条核对生效日期' where id='front-two'");
    await setRunOutput(app, work.id, { pairing: { looks: 2 } });
    const snapshot = await workSnapshot(app, thread.id, await getRun(app, work.id), { user: "owner" });
    expect(snapshot).toContain("Pair 最近看进展：正常 · 仍在逐条核对生效日期");
    expect(snapshot).not.toContain("建议 · 进展结论");
    const outside = await workSnapshot(app, thread.id, await getRun(app, work.id), { user: "reader", spaces: [] }, "reader");
    expect(outside).not.toContain("仍在逐条核对生效日期");
  } finally { prepare.mockRestore(); }
});
it("answer footer only shows watch interventions and does not imply an unanswered choice was settled", () => {
  expect(pairingLine({ looks: 3, nudges: 0, askedOwner: false })).toBe("");
  expect(pairingLine({ looks: 3, nudges: 1 })).toBe("看了 3 次进展，提醒 1 条");
  expect(pairingLine({ looks: 3, nudges: 0, askedOwner: true })).toContain("问了本人");
});

it("retention removes verdicts and skips without erasing run counts or usage", async () => {
  await prunePairNotes(app, Date.parse(to) + 91 * 86400_000);
  const { looks } = await pairingInsights(app, from, to);
  expect(looks).toMatchObject({ rounds: 5, total: 7, averagePerRound: 1.4, nudges: 0, askedOwner: 0,
    skipped: { noAI: 0, capacity: 0, quota: 0 }, usage: { reported: 2, missing: 5 } });
  expect(looks.verdicts.ok).toEqual({ count: 0, share: null });
});

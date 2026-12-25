import { afterAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { addAskSink, cancelHostAsks, getAsk, ROUND_ASKS } from "../../../src/kernel/asks/asks.ts";
import { codeChainFor, type CodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { confirmHold, HOLD_MS, releaseHeldConfirms } from "../../../src/loops/coding/code-confirm-hold.ts";
import { askConfirm } from "../../../src/loops/coding/review/review-chain.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { run } from "../../../src/core/db.ts";
import { OWNER } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
const shown: string[] = [];
addAskSink({ show: async (_app, ask) => { shown.push(ask.id); return true; } });

/** A delegation the conversation's assistant started, its round still running: where `completed` asks to confirm. */
async function delegation(title: string) {
  const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
  const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
  await run(app.db, "update runs set status = 'done' where id = ?", asked.id);
  const r = await createRun(app, { kind: "code", spaceId: "personal", title, input: { task: title, repos: ["personal"], taskMode: true, round: 1 }, parentId: asked.id, userId: OWNER });
  await codeChainFor(app, r);
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  const round = await getRun(app, r.id);
  const hold = await confirmHold(app, r.id, round, false);
  const ask = await askConfirm(app, round, round.output.codeChain as CodeChain, `交办完成：${title}`, "", hold);
  return { conversationId: t.id, asked, round, hold, ask };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the confirm card of a delegation the assistant is still handling", () => {
  it("waits while the assistant's turn is going, and goes out when it ends with the work still unconfirmed", async () => {
    const d = await delegation("同步工作分支到 main");
    expect(d.hold).toBe("assistant");
    await settle();
    expect(shown).not.toContain(d.ask.id);
    // The round is still ending.
    expect(await releaseHeldConfirms(app)).toBe(0);
    await run(app.db, "update runs set status = 'done' where id = ?", d.round.id);
    // The assistant takes its turn with the result.
    const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "编码交办第 1 轮结束", input: { conversationId: d.conversationId, handoff: { kind: "code", runId: d.round.id } }, lane: d.conversationId });
    expect(await releaseHeldConfirms(app)).toBe(0);
    expect(shown).not.toContain(d.ask.id);
    // It ended without pushing: now the owner has something to decide.
    await run(app.db, "update runs set status = 'done' where id = ?", turn.id);
    expect(await releaseHeldConfirms(app)).toBe(1);
    expect(shown).toContain(d.ask.id);
    expect((await getAsk(app, d.ask.id)).status).toBe("pending");
    expect(await releaseHeldConfirms(app)).toBe(0);
  });

  it("is never sent when the assistant pushes or goes on within the hold", async () => {
    const d = await delegation("退款改造");
    await run(app.db, "update runs set status = 'done' where id = ?", d.round.id);
    // A wake-up the assistant set for when this round ends: it is about to act on the result.
    const wake = await createRun(app, { userId: "owner", kind: "wake", title: "唤醒：推送", input: { note: "同步完就推送", target: { conversationId: d.conversationId }, setBy: { runId: d.asked.id, agent: "assistant" }, setAt: new Date().toISOString(), onRunEnd: { runId: d.round.id, purpose: "推送", expiresAt: new Date(Date.now() + 86400_000).toISOString() } } });
    expect(await releaseHeldConfirms(app)).toBe(0);
    // It pushed (apply_code_run closes the round's cards).
    await cancelHostAsks(app, d.round.id, ROUND_ASKS);
    await run(app.db, "update runs set status = 'done' where id = ?", wake.id);
    expect(await releaseHeldConfirms(app)).toBe(0);
    expect(shown).not.toContain(d.ask.id);
    expect((await getAsk(app, d.ask.id)).status).toBe("cancelled");
  });

  it("goes out when the hold runs out, whatever is still going on", async () => {
    const d = await delegation("发布说明");
    await run(app.db, "update runs set status = 'done' where id = ?", d.round.id);
    await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "别的事", input: { conversationId: d.conversationId }, lane: d.conversationId });
    expect(await releaseHeldConfirms(app)).toBe(0);
    await run(app.db, "update asks set created_at = ? where id = ?", new Date(Date.now() - HOLD_MS - 1000).toISOString(), d.ask.id);
    expect(await releaseHeldConfirms(app)).toBe(1);
    expect(shown).toContain(d.ask.id);
  });

  it("is sent at once for work nobody else is handling", async () => {
    const r = await createRun(app, { kind: "code", spaceId: "personal", title: "网页上发起的交办", input: { task: "改说明", repos: ["personal"], taskMode: true, round: 1 }, userId: OWNER });
    const round = await getRun(app, r.id);
    expect(await confirmHold(app, r.id, round, false)).toBeNull();
    const ask = await askConfirm(app, round, null, "交办完成：网页上发起的交办", "", null);
    await settle();
    expect(shown).toContain(ask.id);
  });
});

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { dropFailure, failWrites } from "../../db-backends.ts";
import { dbTurn, run, all } from "../../../src/core/db.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { codeChainFor, settleCodeChain, trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { cancelRun, createRun, runUser, getRun, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";

const app = await testApp();
let warn: ReturnType<typeof vi.spyOn>;
let handoff: Awaited<ReturnType<typeof failWrites>>;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearInterval", "clearTimeout"] });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // Exercise the real scheduler with deterministic local code handlers, no Agent or network.
  registerHandler("code", async ({ run }) => {
    if (run.input.fail) throw new Error("coder failure");
    return { verdict: "approved", review: "结论：通过" };
  });
  await startWorker(app);
  handoff = await failWrites(app.db, "messages", "insert", "private handoff failure", "json_extract(new.meta,'$.codeResult') is not null");
});
afterAll(() => { vi.clearAllTimers(); vi.useRealTimers(); warn.mockRestore(); app.db.close(); });
async function fixture(fail = false) {
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const ask = await dbTurn(async () => {
    const ask = await createRun(app, { userId: "owner", kind: "ask", title: "原交办", input: { conversationId: thread.id } });
    await run(app.db, "update runs set status='done' where id=?", ask.id);
    return ask;
  });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", title: "编码", parentId: ask.id, input: { task: "修改", fail } });
  await codeChainFor(app, code);
  return { ask, code };
}
/** Listening before the run can start: it does once the turn it was made in is over. */
const listening = (terminal: (e: unknown) => unknown, fail = false) => dbTurn(async () => {
  const made = await fixture(fail);
  app.events.on("event", terminal);
  return made;
});
it("keeps an approved run done and emits its terminal event when handoff writing fails", async () => {
  const terminal = vi.fn();
  const { code } = await listening(terminal);
  const result = await waitForRun(app, code.id);
  app.events.off("event", terminal);
  expect(result).toMatchObject({ status: "done", error: null, output: { verdict: "approved" } });
  expect(terminal).toHaveBeenCalledWith({ type: "run", runId: code.id, status: "done" });
  expect(result.output.codeResultMessageId).toBeUndefined();
  expect(await trySettleCodeChain(app, code.id)).toBe(false);
  expect(await getRun(app, code.id)).toMatchObject({ status: "done", error: null });
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private handoff failure");
});
it("preserves the original coder error and delivers failed when settlement also fails", async () => {
  const terminal = vi.fn();
  const { code } = await listening(terminal, true);
  const result = await waitForRun(app, code.id);
  app.events.off("event", terminal);
  expect(result).toMatchObject({ status: "failed", error: "coder failure" });
  expect(terminal).toHaveBeenCalledWith({ type: "run", runId: code.id, status: "failed" });
});
it("cancels a queued run and emits cancelled even when its handoff fails", async () => {
  const terminal = vi.fn();
  const code = await dbTurn(async () => {
    const { code } = await listening(terminal);
    await cancelRun(app, code.id);
    return code;
  });
  app.events.off("event", terminal);
  expect(await getRun(app, code.id)).toMatchObject({ status: "cancelled", error: null });
  expect(terminal).toHaveBeenCalledWith({ type: "run", runId: code.id, status: "cancelled" });
});
it("can retry bookkeeping idempotently after the fault is removed and clears stale approval wait state", async () => {
  const { ask, code } = await fixture();
  await waitForRun(app, code.id);
  await dropFailure(app.db, "messages", handoff);
  await run(app.db, "update runs set output=json_set(output,'$.codeChain.awaitingUser',json('true'),'$.codeChain.waitReason','auto-limit') where id in (?,?)", ask.id, code.id);
  await settleCodeChain(app, code.id);
  const messageId = (await getRun(app, code.id)).output.codeResultMessageId;
  expect(messageId).toBeTruthy();
  await settleCodeChain(app, code.id);
  expect((await getRun(app, code.id)).output.codeResultMessageId).toBe(messageId);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: false });
  expect(((await getRun(app, ask.id)).output.codeChain as any).waitReason).toBeUndefined();
  expect(await getRun(app, code.id)).toMatchObject({ status: "done", error: null });
});
it("wakes the assistant once in the asking conversation when the chain stops, without coding tools", async () => {
  const { code } = await fixture();
  await waitForRun(app, code.id);
  await trySettleCodeChain(app, code.id);
  await trySettleCodeChain(app, code.id);
  const wakes = await all<{ input: string; lane: string }>(app.db, "select input, lane from runs where kind = 'ask' and json_extract(input, '$.handoff.runId') = ?", code.id);
  expect(wakes).toHaveLength(1);
  const input = JSON.parse(wakes[0].input);
  expect(wakes[0].lane).toBe(input.conversationId);
  expect(input.messageIds).toEqual([(await getRun(app, code.id)).output.codeResultMessageId]);
  expect(input.denyTools).toEqual(expect.arrayContaining(["delegate_code", "continue_code_run", "apply_code_run"]));
});

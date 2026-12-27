import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rested, testApp, until } from "../../../../helpers.ts";
import { dropFailure, failWrites } from "../../../../db-backends.ts";
import { run } from "../../../../../src/core/db.ts";
import * as db from "../../../../../src/core/db.ts";
import { createThread, updateThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { createRun, runUser, getRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { codeChainFor, trySettleCodeChain } from "../../../../../src/loops/coding/tasks/code-chain.ts";
import { addTask } from "../../../../../src/loops/coding/tasks/code-tasks.ts";
import { registerCodeProgress } from "../../../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

// The poll runs every 3 seconds on the main thread. What it costs is counted here: Git processes
// (each a `spawnSync`) and card builds (each reads the run, its tasks and reviews).
const counts = vi.hoisted(() => ({ git: 0, cards: 0 }));
vi.mock("../../../../../src/core/git.ts", async (orig) => {
  const m = await orig<typeof import("../../../../../src/core/git.ts")>();
  return { ...m, git: (...a: Parameters<typeof m.git>) => { counts.git++; return m.git(...a); } };
});
vi.mock("../../../../../src/loops/coding/tasks/code-tasks.ts", async (orig) => {
  const m = await orig<typeof import("../../../../../src/loops/coding/tasks/code-tasks.ts")>();
  return { ...m, recordedTasks: async (...a: Parameters<typeof m.recordedTasks>) => { counts.cards++; return m.recordedTasks(...a); } };
});

let app: Awaited<ReturnType<typeof testApp>>;
let dispose: (() => void) | undefined;
const reply = vi.fn();
const patch = vi.fn();
const list = vi.fn();
beforeEach(async () => {
  vi.useFakeTimers();
  app = await testApp();
  countWrites(app.db);
  counts.git = 0;
  counts.cards = 0;
  reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: "om_card" } });
  patch.mockReset().mockResolvedValue({ code: 0 });
  list.mockReset().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_topic_anchor" }] } });
  setLarkClient({ im: { message: { reply, patch, list } } });
});
afterEach(() => { dispose?.(); dispose = undefined; vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); setLarkClient(null); app.db.close(); });

/**
 * Count affected rows at the async entry points. exec counts calls outside transaction control.
 */
let written = 0;
function countWrites(target: typeof app.db) {
  written = 0;
  const write = db.run, exec = db.exec;
  vi.spyOn(db, "run").mockImplementation(async (conn: db.Db, sql: string, ...params: db.SqlParams) => {
    const result = await write(conn, sql, ...params);
    if (conn === target) written += Number(result.changes);
    return result;
  });
  vi.spyOn(db, "exec").mockImplementation((conn, sql) => {
    if (conn === target && !/^\s*(begin|commit|rollback|savepoint|release|end)\b/i.test(sql)) written++;
    return exec(conn, sql);
  });
}
const changes = () => written;

/** One delegation; `lark` gives it a progress card in a Feishu topic, else it was asked on the web page. */
async function chain(i: number, opts: { lark: boolean; taskWork?: boolean }) {
  const t = opts.lark
    ? await createThread(app, { spaceId: "personal", channel: "lark", key: `oc_example${i}#omt_example${i}`, userId: "owner" })
    : await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  if (opts.lark) await updateThread(app, t.id, { settings: { ...t.settings, lastMessageId: `om_original${i}` } });
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "实现", input: { conversationId: t.id } });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", title: "实现", parentId: ask.id, input: { task: "修复", round: 1, ...(opts.taskWork ? { taskMode: true } : {}) } });
  if (opts.taskWork) {
    // A worktree with commits: listing tasks with their commits asks Git; the card must not.
    await setRunOutput(app, code.id, { worktrees: [{ space: "personal", path: app.home, branch: `omem/${code.id}`, base: "0".repeat(40), commits: true, diffBase: "0".repeat(40) }] });
    await addTask(app, code.id, { title: "退款按行计算", kind: "build" }, "coder");
    await run(app.db, "update code_tasks set commits = ? where work_id = ?", JSON.stringify({ personal: ["1".repeat(40)] }), code.id);
  }
  return { t, ask, code, chain: (await codeChainFor(app, await getRun(app, code.id)))! };
}
async function finish(id: string, status: string, output: Record<string, unknown>) {
  await setRunOutput(app, id, output);
  await run(app.db, "update runs set status=? where id=?", status, id);
}
async function tick(ms: number) {
  await rested();
  await vi.advanceTimersByTimeAsync(ms);
  await rested();
}
async function polls(n: number) {
  for (let i = 0; i < n; i++) await tick(3000);
}

it("a hundred old delegations with nothing to do: ten polls start no Git, build no card and write nothing", async () => {
  for (let i = 0; i < 100; i++) {
    const kind = i % 5;
    if (kind === 0) {
      // Asked on the web page: no card, only the handoff, which is done once.
      const { code } = await chain(i, { lark: false });
      await finish(code.id, ["failed", "cancelled", "done"][i % 3], { verdict: "changes-requested" });
    } else if (kind === 1) {
      // The card could not be delivered five times (the topic is gone): it stays as it is.
      const { ask, code } = await chain(i, { lark: true });
      await finish(code.id, "failed", {});
      await setRunOutput(app, ask.id, { codeProgress: { status: "failed", attempts: 5, checkpoint: `${code.id}:failed:`, operation: "update", error: "飞书 API 错误 230011" } });
    } else if (kind === 2) {
      // Coding is done and the review plan waits for the owner: nothing runs.
      const { code } = await chain(i, { lark: true, taskWork: true });
      await finish(code.id, "done", { verdict: "awaiting-plan", reviewStage: "plan" });
    } else if (kind === 3) {
      // Finished, final card delivered, result handed to the assistant.
      const { code } = await chain(i, { lark: true });
      await finish(code.id, "done", { verdict: "approved", review: "结论：通过" });
    } else {
      const { code } = await chain(i, { lark: true, taskWork: true });
      await finish(code.id, "done", { verdict: "changes-requested", review: "结论：要求修改" });
    }
  }
  dispose = await registerCodeProgress(app);
  // Startup catches up once: cards sent, handoffs written.
  await polls(5);
  const sent = reply.mock.calls.length + patch.mock.calls.length;
  expect(sent).toBeGreaterThan(0);
  const before = { git: counts.git, cards: counts.cards, writes: changes() };
  await polls(10);
  expect(counts.git - before.git).toBe(0);
  expect(counts.cards - before.cards).toBe(0);
  expect(changes() - before.writes).toBe(0);
  expect(reply.mock.calls.length + patch.mock.calls.length).toBe(sent);
}, 60_000);

it.each(["done", "failed"])("编码为 %s 时，补审排队期间的轮询和迟到事件不提前交回助手", async status => {
  const { ask, code } = await chain(1, { lark: false });
  await finish(code.id, status, { verdict: null, reviewStage: "queued", pendingReview: { codeRunId: code.id, checks: ["review-business"] } });
  const retry = await createRun(app, { userId: "owner", kind: "review", title: "补审", parentId: code.id, input: { codeRunId: code.id } });
  dispose = await registerCodeProgress(app);
  await polls(2);
  await trySettleCodeChain(app, code.id);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: false });
  expect((await getRun(app, code.id)).output.codeResultMessageId).toBeUndefined();
  await finish(retry.id, "done", {});
  await finish(code.id, "done", { verdict: "approved", reviewStage: "done", pendingReview: null });
  await trySettleCodeChain(app, code.id);
  expect((await getRun(app, code.id)).output.codeResultMessageId).toBeTruthy();
});

it.each(["done", "failed"])("点名评审未完成（%s）恢复一次等待状态，之后不再反复收尾", async status => {
  const { ask, code } = await chain(1, { lark: true });
  await finish(code.id, status, { verdict: "awaiting-review", reviewStage: "incomplete" });
  dispose = await registerCodeProgress(app);
  await polls(2);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: true, waitReason: "review" });
  const before = changes();
  await polls(5);
  expect(changes()).toBe(before);
  expect(reply).toHaveBeenCalledOnce();
  expect(patch).not.toHaveBeenCalled();
  expect((await getRun(app, code.id)).output.codeResultMessageId).toBeUndefined();
});

it("a chain waiting for the owner rebuilds its card only when something about it changes", async () => {
  const { ask, code } = await chain(1, { lark: true, taskWork: true });
  await finish(code.id, "done", { verdict: "awaiting-plan", reviewStage: "plan" });
  dispose = await registerCodeProgress(app);
  await polls(3);
  expect(reply).toHaveBeenCalledTimes(1);
  const built = counts.cards;
  await polls(10);
  expect(counts.cards).toBe(built);
  // An event about its run: the card is built again, and stays as it was.
  await app.emit({ type: "run-event", runId: code.id, seq: 1, event: { type: "status", data: {}, at: new Date().toISOString() } });
  await tick(10);
  expect(counts.cards).toBe(built + 1);
  expect(patch).not.toHaveBeenCalled();
  // A task now waits for the owner's decision (no run event): the next poll sees it and updates the card.
  await addTask(app, code.id, { title: "保留旧接口吗", kind: "build", state: "owner", question: "保留旧接口吗", options: ["保留", "去掉"] }, "lead");
  await polls(1);
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0][0].data.content).toContain("等你决定 1 项");
  await polls(5);
  expect(patch).toHaveBeenCalledTimes(1);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "sent" });
});

it("a running chain still follows its run on every poll", async () => {
  const { code } = await chain(1, { lark: true });
  await run(app.db, "update runs set status='running' where id=?", code.id);
  dispose = await registerCodeProgress(app);
  await polls(1);
  expect(reply).toHaveBeenCalledTimes(1);
  // Written without an event (another process): the poll picks it up.
  await setRunOutput(app, code.id, { reviewStage: "checks" });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await polls(2);
  expect(patch).toHaveBeenCalled();
  expect(patch.mock.calls.at(-1)![0].data.content).toContain("评审中");
});

it("an update held back within 3 seconds of the last one is sent after them without a poll", async () => {
  const { code } = await chain(1, { lark: true });
  await finish(code.id, "done", { verdict: "awaiting-plan", reviewStage: "plan" });
  dispose = await registerCodeProgress(app);
  await tick(10);
  expect(reply).toHaveBeenCalledTimes(1);
  // The owner confirmed the plan; the review started 1 second after the card was sent.
  await tick(1000);
  await setRunOutput(app, code.id, { reviewStage: "checks", verdict: null });
  await app.emit({ type: "run-event", runId: code.id, seq: 1, event: { type: "status", data: {}, at: new Date().toISOString() } });
  await tick(10);
  expect(patch).not.toHaveBeenCalled();
  await tick(2100);
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0][0].data.content).toContain("评审中");
});

it("handoff bookkeeping that keeps failing backs off and stops; it is not retried every 3 seconds", async () => {
  const { code } = await chain(1, { lark: false });
  await finish(code.id, "failed", {});
  const handoff = await failWrites(app.db, "messages", "insert", "private failure", "json_extract(new.meta,'$.codeResult') is not null");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    dispose = await registerCodeProgress(app);
    await polls(20);
    const tries = warn.mock.calls.filter((c) => String(c[0]).includes("编码交办收尾失败")).length;
    // 0, 3, 9, 21, 45 s: five tries in a minute, not twenty.
    expect(tries).toBeGreaterThanOrEqual(4);
    expect(tries).toBeLessThanOrEqual(6);
    await polls(6 * 3600_000 / 3000);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("编码交办收尾失败")).length).toBe(12);
    // Fixed later: a change of the run, seen by the periodic full read (or an event, or a restart), tries again.
    await dropFailure(app.db, "messages", handoff);
    await setRunOutput(app, code.id, { note: "改过" });
    await polls(5 * 60_000 / 3000);
    expect((await getRun(app, code.id)).output.codeResultMessageId).toBeTruthy();
  } finally { warn.mockRestore(); }
});

it("a failed delivery is tried again by the poll on its own schedule, then left alone", async () => {
  const { ask, code } = await chain(1, { lark: true });
  await finish(code.id, "done", { verdict: "changes-requested", review: "结论：要求修改" });
  reply.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  const recorded = (attempts: number) => until(async () => {
    const progress = (await getRun(app, ask.id)).output.codeProgress as { status: string; attempts: number } | undefined;
    return progress?.status === (attempts ? "failed" : "sent") && progress.attempts === attempts;
  });
  dispose = await registerCodeProgress(app);
  expect(await recorded(1)).toBe(true);
  expect(reply).toHaveBeenCalledTimes(1);
  // 3 s, then 6 s later.
  await polls(1);
  expect(await recorded(2)).toBe(true);
  expect(reply).toHaveBeenCalledTimes(2);
  await polls(2);
  expect(await recorded(0)).toBe(true);
  expect(reply).toHaveBeenCalledTimes(3);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "sent" });
  const built = counts.cards;
  await polls(10);
  expect(reply).toHaveBeenCalledTimes(3);
  expect(counts.cards).toBe(built);
});

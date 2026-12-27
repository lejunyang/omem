import { upsertSource } from "../../../../../src/context/sources/store.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../../../../../src/core/app.ts";
import { moving, rested, testApp } from "../../../../helpers.ts";
import { dropFailure, failWrites } from "../../../../db-backends.ts";
import { run, one } from "../../../../../src/core/db.ts";
import { createThread, getThread, updateThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { createRun, runUser, getRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { codeChainFor, queueNextCodeRound } from "../../../../../src/loops/coding/tasks/code-chain.ts";
import { recordReview } from "../../../../../src/loops/coding/review/review.ts";
import { flushCodeProgress, retryCodeProgress, registerCodeProgress, settleCodeChain, snapshot, startCodeProgress } from "../../../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
let app: Awaited<ReturnType<typeof testApp>>;
let dispose: (() => void) | undefined;
const reply = vi.fn();
const patch = vi.fn();
const list = vi.fn();
beforeEach(async () => {
  vi.useFakeTimers();
  app = await testApp();
  reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: "om_card" } });
  patch.mockReset().mockResolvedValue({ code: 0 });
  list.mockReset().mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_topic_anchor" }] } });
  setLarkClient({ im: { message: { reply, patch, list } } });
});
afterEach(() => { dispose?.(); dispose = undefined; vi.clearAllTimers(); vi.useRealTimers(); setLarkClient(null); app.db.close(); });
async function fixture(input: Record<string, unknown> = {}) {
  const t = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_example#omt_example", userId: "owner" });
  await updateThread(app, t.id, { settings: { ...t.settings, lastMessageId: "om_original" } });
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "实现", input: { conversationId: t.id } });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", title: "实现", parentId: ask.id, input: { task: "修复", round: 1, ...input } });
  await run(app.db, "update runs set status='running' where id=?", code.id);
  return { t, ask, code, chain: (await codeChainFor(app, await getRun(app, code.id)))! };
}
it("persists sanitized creation failure, retries the same topic with a stable UUID and leaves the original anchor intact", async () => {
  const { t, ask, chain } = await fixture();
  reply.mockRejectedValueOnce(new Error("token=SECRET oc_private private text"));
  await flushCodeProgress(app, ask.id);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "failed", attempts: 1, operation: "create" });
  expect(JSON.stringify((await getRun(app, ask.id)).output)).not.toContain("SECRET");
  await startCodeProgress(app, chain); // repeated start must not block eventual recovery
  await vi.advanceTimersByTimeAsync(3000);
  await flushCodeProgress(app, ask.id);
  expect(reply).toHaveBeenCalledTimes(2);
  expect(reply.mock.calls[0][0]).toEqual(reply.mock.calls[1][0]);
  expect(reply.mock.calls[1][0]).toMatchObject({ path: { message_id: "om_topic_anchor" }, data: { reply_in_thread: true } });
  expect((await getThread(app, t.id)).settings.lastMessageId).toBe("om_original");
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_card" });
});
it("recovers a failed terminal update on restart and deduplicates completed snapshots", async () => {
  const { ask, code } = await fixture();
  await flushCodeProgress(app, ask.id);
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/Guide", title: "退款说明", text: "先审核" });
  await setRunOutput(app, code.id, { review: `结论：要求修改。还有两处问题。 [依据](src:${doc.id}#L1)`, verdict: "changes-requested" });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  patch.mockRejectedValueOnce(Object.assign(new Error("secret"), { code: 230001 }));
  await flushCodeProgress(app, ask.id);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "failed", operation: "update", error: "飞书 API 错误 230001" });
  // All in-memory workers are gone; registration rebuilds solely from DB.
  dispose = await registerCodeProgress(app);
  await vi.advanceTimersByTimeAsync(3000);
  await flushCodeProgress(app, ask.id);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0].data.content).toContain("还有两处问题");
  expect(patch.mock.calls[1][0].data.content).toContain("[依据](https://tenant.larkoffice.com/docx/Guide)");
  await flushCodeProgress(app, ask.id);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(reply).toHaveBeenCalledTimes(1);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: true, waitReason: "review" });
});
it("creates a missing card after restart, keeps all round reviews and reopens after manual continuation", async () => {
  const { ask, code, chain } = await fixture();
  await setRunOutput(app, code.id, { review: "第一轮独立评审", verdict: "changes-requested" });
  const next = (await queueNextCodeRound(app, chain, "改"))!;
  await setRunOutput(app, next.run.id, { review: "第二轮独立评审", verdict: "approved" });
  await run(app.db, "update runs set status='done' where id in (?,?)", code.id, next.run.id);
  // Terminal cards whose delivery failed must be restored too.
  await setRunOutput(app, ask.id, { codeProgress: { status: "failed", attempts: 1 } });
  dispose = await registerCodeProgress(app);
  await flushCodeProgress(app, ask.id);
  const content = reply.mock.calls[0][0].data.content;
  expect(content).toContain("第一轮独立评审"); expect(content).toContain("第二轮独立评审");
  await vi.advanceTimersByTimeAsync(3000);
  const third = (await queueNextCodeRound(app, next.chain, "新调整", { manual: true }))!;
  await flushCodeProgress(app, ask.id);
  expect(patch.mock.calls.at(-1)![0].data.content).toContain("第 3 轮");
  expect(reply).toHaveBeenCalledTimes(1);
  expect(third.run.input.continueFrom).toBe(code.id);
});
it("limits retries and deduplicates concurrent creation", async () => {
  const { ask } = await fixture();
  await Promise.all([flushCodeProgress(app, ask.id), flushCodeProgress(app, ask.id)]);
  expect(reply).toHaveBeenCalledTimes(1);
  await setRunOutput(app, ((await getRun(app, ask.id)).output.codeChain as any).lastCodeRunId, { review: "失败", verdict: "changes-requested" });
  patch.mockRejectedValue(new Error("private payload"));
  for (let i = 0; i < 8; i++) { await vi.advanceTimersByTimeAsync(60000); await flushCodeProgress(app, ask.id); }
  expect(patch).toHaveBeenCalledTimes(5);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "failed", attempts: 5 });
});
it("does not fall out of an existing topic when anchor lookup fails", async () => {
  const { ask } = await fixture();
  list.mockResolvedValue({ code: 230001 });
  await flushCodeProgress(app, ask.id);
  expect(reply).not.toHaveBeenCalled();
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "failed", operation: "anchor" });
});

it("rejects a stale automatic caller while a newer round is running with progress registered", async () => {
  const { chain, ask } = await fixture();
  dispose = await registerCodeProgress(app);
  await flushCodeProgress(app, ask.id);
  const second = (await queueNextCodeRound(app, chain, "第二轮"))!;
  expect(second).not.toBeNull();
  await run(app.db, "update runs set status='running' where id=?", second.run.id);
  expect(await queueNextCodeRound(app, chain, "旧轮迟到的回调")).toBeNull();
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ round: 2 });
});
it("can explicitly retry an exhausted delivery without another coding round", async () => {
  const { ask, code } = await fixture();
  reply.mockRejectedValue(new Error("timeout"));
  for (let i = 0; i < 5; i++) { await flushCodeProgress(app, ask.id); await vi.advanceTimersByTimeAsync(60000); }
  expect(reply).toHaveBeenCalledTimes(5);
  reply.mockResolvedValue({ code: 0, data: { message_id: "om_card" } });
  expect(await retryCodeProgress(app, ask.id)).toMatchObject({ status: "sent", attempts: 0 });
  expect(((await getRun(app, ask.id)).output.codeChain as any).lastCodeRunId).toBe(code.id);
});
it("refreshes an explicitly rejected anchor and skips deleted topic messages", async () => {
  const { ask } = await fixture();
  reply.mockResolvedValueOnce({ code: 230001, msg: "message unavailable" });
  await flushCodeProgress(app, ask.id);
  list.mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_deleted", deleted: true }, { message_id: "om_fresh" }] } });
  await vi.advanceTimersByTimeAsync(3000);
  await flushCodeProgress(app, ask.id);
  expect(reply.mock.calls[1][0].path.message_id).toBe("om_fresh");
  expect(reply.mock.calls[1][0].data.reply_in_thread).toBe(true);
});
it("leases creation across two app instances sharing the database", async () => {
  const { ask } = await fixture();
  const other = await App.open(app.home);
  let release!: (v: unknown) => void;
  reply.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const first = flushCodeProgress(app, ask.id);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
  await flushCodeProgress(other, ask.id);
  expect(reply).toHaveBeenCalledTimes(1);
  release({ code: 0, data: { message_id: "om_card" } });
  await first;
  other.db.close();
});
it("uses an ordinary reply for a private chat based on chat_mode", async () => {
  const { ask, chain } = await fixture();
  const privateChain = { ...chain, larkKey: "oc_private" };
  const { saveCodeChain } = await import("../../../../../src/loops/coding/tasks/code-chain.ts");
  await saveCodeChain(app, privateChain, ask.id, ...chain.rounds);
  setLarkClient({ im: { message: { reply, patch, list }, chat: { get: vi.fn().mockResolvedValue({ code: 0, data: { chat_mode: "p2p", chat_type: "private" } }) } } });
  await flushCodeProgress(app, ask.id);
  expect(reply.mock.calls[0][0].data.reply_in_thread).toBe(false);
});
it("recovers a creation accepted before process death without creating another card", async () => {
  const { ask } = await fixture();
  await setRunOutput(app, ask.id, { codeProgress: { status: "pending", operation: "create", attempts: 1, leaseUntil: Date.now() - 1 } });
  list.mockResolvedValue({ code: 0, data: { items: [{ message_id: "om_accepted", msg_type: "interactive", sender: { sender_type: "app" }, body: { content: `交办标识：${ask.id}` } }] } });
  await flushCodeProgress(app, ask.id);
  expect(reply).not.toHaveBeenCalled();
  expect(patch.mock.calls[0][0].path.message_id).toBe("om_accepted");
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_accepted" });
});
it("persists reconciliation pagination instead of repeatedly searching only the first page", async () => {
  const { ask } = await fixture();
  await setRunOutput(app, ask.id, { codeProgress: { status: "pending", operation: "create", attempts: 1 } });
  list.mockResolvedValueOnce({ code: 0, data: { items: [], has_more: true, page_token: "page-2" } });
  await flushCodeProgress(app, ask.id);
  expect(reply).not.toHaveBeenCalled();
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ reconciliationPageToken: "page-2" });
  list.mockResolvedValueOnce({ code: 0, data: { items: [{ message_id: "om_old_card", msg_type: "interactive", sender: { sender_type: "app" }, body: { content: ask.id } }] } });
  await retryCodeProgress(app, ask.id);
  expect(list.mock.calls[1][0].params.page_token).toBe("page-2");
  expect(reply).not.toHaveBeenCalled();
  expect(patch.mock.calls[0][0].path.message_id).toBe("om_old_card");
});
it("gives an exhausted missing card one finite retry budget per startup", async () => {
  const { ask, code } = await fixture();
  await setRunOutput(app, ask.id, { codeProgress: { status: "failed", operation: "create", attempts: 5, checkpoint: `${code.id}:active` } });
  reply.mockRejectedValue(new Error("offline"));
  dispose = await registerCodeProgress(app);
  await flushCodeProgress(app, ask.id);
  for (let i = 0; i < 40; i++) { await vi.advanceTimersByTimeAsync(3000); await rested(); }
  expect(reply).toHaveBeenCalledTimes(5);
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ attempts: 5, status: "failed" });
  await vi.advanceTimersByTimeAsync(60000);
  await rested();
  expect(reply).toHaveBeenCalledTimes(5); // polling must not replenish the budget
  dispose?.();
  reply.mockResolvedValue({ code: 0, data: { message_id: "om_recovered" } });
  dispose = await registerCodeProgress(app);
  await flushCodeProgress(app, ask.id);
  expect(reply).toHaveBeenCalledTimes(6);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_recovered" });
});
it.each(["recalled", "not-found"])("replaces a confirmed %s card with a new UUID in the original topic", async (reason) => {
  const { ask } = await fixture();
  await flushCodeProgress(app, ask.id);
  const originalUuid = reply.mock.calls[0][0].data.uuid;
  if (reason === "recalled") patch.mockResolvedValueOnce({ code: 230011, msg: "The message is recalled." });
  else patch.mockRejectedValueOnce(Object.assign(new Error("Not Found"), { response: { status: 404 } }));
  await retryCodeProgress(app, ask.id); // explicit retry must verify even an unchanged snapshot
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: null });
  expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ cardGeneration: 1, operation: "create", status: "failed" });
  list.mockResolvedValue({ code: 0, data: { items: [
    { message_id: "om_card", deleted: true, msg_type: "interactive", sender: { sender_type: "app" }, body: { content: ask.id } },
    { message_id: "om_anchor" },
  ] } });
  reply.mockResolvedValueOnce({ code: 0, data: { message_id: "om_replacement" } });
  await retryCodeProgress(app, ask.id);
  expect(reply).toHaveBeenCalledTimes(2);
  expect(reply.mock.calls[1][0]).toMatchObject({ path: { message_id: "om_anchor" }, data: { reply_in_thread: true } });
  expect(reply.mock.calls[1][0].data.uuid).not.toBe(originalUuid);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_replacement" });
});
it.each([230001, 230002, 230020])("keeps the card ID on API error %s rather than creating duplicates", async (code) => {
  const { ask } = await fixture();
  await flushCodeProgress(app, ask.id);
  patch.mockResolvedValueOnce({ code, msg: "API error" });
  const retried = retryCodeProgress(app, ask.id);
  // A frequency limit (230020) is tried again after a short wait (updateLarkCard); the others fail at once.
  await moving(retried, 1500);
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_card" });
  expect(reply).toHaveBeenCalledTimes(1);
});
it("isolates a corrupt historical chain so later chains still recover on startup and polling", async () => {
  const broken = await fixture();
  await setRunOutput(app, broken.ask.id, { codeChain: { ...broken.chain, lastCodeRunId: "r_missing" } });
  const healthy = await fixture();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect((async () => { dispose = await registerCodeProgress(app); })()).resolves.not.toThrow();
    await flushCodeProgress(app, healthy.ask.id);
    expect((await getRun(app, healthy.ask.id)).output.codeChain).toMatchObject({ larkMessageId: "om_card" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(reply).toHaveBeenCalledTimes(1);
  } finally { warn.mockRestore(); }
});
it("does not interrupt later event listeners and retries failed handoff after the final card was sent", async () => {
  const { ask, code } = await fixture();
  await setRunOutput(app, code.id, { verdict: "approved", review: "结论：通过" });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await setRunOutput(app, ask.id, { codeProgress: { status: "pending", attempts: 0 } });
  const handoff = await failWrites(app.db, "messages", "insert", "private failure", "json_extract(new.meta,'$.codeResult') is not null");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const later = vi.fn();
  try {
    dispose = await registerCodeProgress(app);
    app.events.on("event", later);
    await expect((() => app.emit({ type: "run", runId: code.id, status: "done" }))()).resolves.not.toThrow();
    expect(later).toHaveBeenCalledWith({ type: "run", runId: code.id, status: "done" });
    await flushCodeProgress(app, ask.id);
    expect((await getRun(app, ask.id)).output.codeProgress).toMatchObject({ status: "sent" });
    expect((await getRun(app, code.id)).output.codeResultMessageId).toBeUndefined();
    await dropFailure(app.db, "messages", handoff);
    await vi.advanceTimersByTimeAsync(3000);
    await rested();
    expect((await getRun(app, code.id)).output.codeResultMessageId).toBeTruthy();
    expect(await getRun(app, code.id)).toMatchObject({ status: "done", error: null });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalled();
  } finally { app.events.off("event", later); warn.mockRestore(); }
});
it("shows a cancelled run as awaiting handling even if its review was already approved", async () => {
  const { ask, code } = await fixture();
  await setRunOutput(app, code.id, { verdict: "approved", review: "结论：通过" });
  await run(app.db, "update runs set status='cancelled' where id=?", code.id);
  dispose = await registerCodeProgress(app);
  await flushCodeProgress(app, ask.id);
  const card = reply.mock.calls[0][0].data.content;
  expect(card).toContain("运行已取消，等你处理");
  expect(card).not.toContain("完成，评审通过");
  expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: true, waitReason: "failed" });
  const message = (await one<{ text: string }>(app.db, "select text from messages where run_id=?", code.id))!;
  expect(message.text).toContain("已结束：cancelled");
  expect(message.text).toContain("等待本人处理");
});

it("the card shows the state only; the coder's process stays out of it (that is the thinking bubbles')", async () => {
  const { ask, code } = await fixture();
  const { addRunEvent } = await import("../../../../../src/kernel/agent/run/runs.ts");
  await addRunEvent(app, code.id, "status", { text: "已在工作区开始编码" });
  for (let i = 0; i < 20; i++) await addRunEvent(app, code.id, "text", { text: `模型输出片段${i}` });
  await addRunEvent(app, code.id, "tool", { title: "运行 pnpm test" });
  await flushCodeProgress(app, ask.id);
  const card = JSON.stringify(reply.mock.calls.at(-1)![0]);
  expect(card).toContain("进行中");
  for (const t of ["已在工作区开始编码", "模型输出片段", "运行 pnpm test"]) expect(card).not.toContain(t);
});

it("a pushed delegation's card says so, and the check is one short line", async () => {
  const { ask, code } = await fixture();
  await setRunOutput(app, code.id, { verdict: "approved", review: "结论：通过", repos: [{ space: "personal", diffStat: " a.ts | 2 +-\n 51 files changed, 810 insertions(+), 908 deletions(-)", check: { command: "node .tools/pnpm --dir packages/very-long-name run build && pnpm test:ui", code: 0, ms: 393_000 } }] });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await flushCodeProgress(app, ask.id);
  const card = reply.mock.calls.at(-1)![0].data.content;
  expect(card).toContain("编码 · 实现");
  expect(card).toContain("检查通过，用时 6 分 33 秒 · 改了 51 个文件，+810 −908");
  expect(card).not.toContain("test:ui");
  expect(card).toContain(`交办标识：${ask.id}`);
  // Pushed afterwards (apply_code_run): the card follows, it no longer waits for a push.
  await setRunOutput(app, code.id, { appliedAt: new Date().toISOString(), pushed: [{ space: "personal", branch: "feat/refund", head: "98fdaaec29ac32ad" }] });
  await flushCodeProgress(app, ask.id);
  const after = patch.mock.calls.at(-1)![0].data.content;
  expect(after).toContain("已推送到 `feat/refund`（98fdaaec）");
});

it.each(["普通交办", "修改项", "本人分支", "他人分支"])("%s点名项未交时保留各项结论，等发起人处理", async mode => {
  const branches = mode.endsWith("分支") ? { personal: { branch: "feat/refund" } } : undefined;
  const { ask, code, chain } = await fixture({ branches, othersWork: mode === "他人分支", taskMode: mode === "修改项", reviewChecks: ["review-business"] });
  const result = { codeRunId: code.id, round: 1, findings: [] };
  await recordReview(app, { ...result, check: "reviewer", verdict: "approved", summary: "功能通过" });
  await recordReview(app, { ...result, check: "review-business", verdict: "failed", summary: "未交卷" });
  const plan = { checks: ["reviewer", "review-business"], required: ["review-business"] };
  await setRunOutput(app, code.id, { verdict: "awaiting-review", review: "业务未完成", reviewStage: "incomplete", reviewPlan: plan });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await flushCodeProgress(app, ask.id);
  const card = reply.mock.calls.at(-1)![0].data.content;
  expect(card).toContain("点名评审未完成，等你处理");
  expect(card).toContain("功能：通过");
  expect(card).toContain("业务：没有完成");
  expect(card).not.toMatch(/要求修改|评审完成|意见给作者|已停下|awaiting-review/);
  await setRunOutput(app, code.id, { verdict: null, reviewStage: "queued", reviewMissing: { required: plan.required } });
  const child = await createRun(app, { kind: "review", title: "补审", userId: "owner", parentId: code.id, input: { codeRunId: code.id } });
  await vi.advanceTimersByTimeAsync(3000);
  await flushCodeProgress(app, ask.id);
  const active = patch.mock.calls.at(-1)![0].data.content;
  expect(active).toContain("评审中");
  expect(active).not.toMatch(/已停下|等你处理|本轮已放行/);
  await run(app.db, "update runs set status='done' where id=?", child.id);
  // A finished retry without a verdict must not keep the stale queued phase on screen.
  expect(JSON.stringify(await snapshot(app, chain))).toContain("点名评审未完成，等你处理");
  const retry = mode === "修改项";
  if (retry) await recordReview(app, { ...result, check: "review-business", verdict: "approved", summary: "补审通过" });
  await setRunOutput(app, code.id, { verdict: "approved", reviewStage: "done", review: retry ? "补审通过" : "已放行本轮缺项", reviewWaiver: retry ? null : { checks: ["review-business"] } });
  await flushCodeProgress(app, ask.id);
  const after = patch.mock.calls.at(-1)![0].data.content;
  expect(after).toContain(branches ? "评审完成：可以合" : mode === "修改项" ? "完成，等你确认推送" : "完成，评审通过");
  expect(after).toContain(retry ? "业务：通过" : "业务：没有完成（本轮已放行）");
  expect(after).not.toContain("等你处理");
});

it("a review of someone else's branch is titled as a review and leaves no decision to the owner", async () => {
  const t = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_example#omt_example", userId: "owner" });
  await updateThread(app, t.id, { settings: { ...t.settings, lastMessageId: "om_original" } });
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "评审", input: { conversationId: t.id } });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", title: "只读评审：退款改造", parentId: ask.id, input: { task: "评审", round: 1, branches: { personal: { branch: "feat/refund" } }, othersWork: true } });
  await codeChainFor(app, await getRun(app, code.id));
  await setRunOutput(app, code.id, { verdict: "changes-requested", review: "两处要改", reviewStop: "disagreement", coderSummary: "无" });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await flushCodeProgress(app, ask.id);
  const card = reply.mock.calls.at(-1)![0].data.content;
  expect(card).toContain("分支评审 · 只读评审：退款改造");
  expect(card).toContain("评审完成：意见给作者");
  expect(card).toContain("评审意见 · 要求修改");
  for (const s of ["编码交办", "编码说明", "停下来等你决定", "changes-requested"]) expect(card).not.toContain(s);
});

import { afterEach, describe, expect, it } from "vitest";
import { codeChainFor, codeChainRounds, finishCodeAssistantTurn, followOwner, queueNextCodeRound, maxCodeRounds, trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { answerAsk, createAsk, getAsk, listAsks, waitForAnswer } from "../../../src/kernel/asks/asks.ts";
import { codeQuestionAnswers } from "../../../src/loops/coding/code-questions.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { createRun, getRun, listRuns, runUser, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createUser } from "../../../src/core/users.ts";
import { pendingView } from "../../../src/context/items/pending.ts";
import { requestSplit } from "../../../src/loops/coding/review/review-chain.ts";
import { run, one } from "../../../src/core/db.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { settleCodeChain } from "../../../src/adapters/channels/lark/cards/lark-code-progress.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const a of apps.splice(0)) a.db.close();
});

async function fixture() {
  const app = await testApp();
  apps.push(app);
  const thread = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_chat#topic", userId: "owner" });
  const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "修个 bug", input: { conversationId: thread.id }, lane: thread.id });
  const code = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "personal", title: "交办", input: { task: "修", repos: ["personal"] }, parentId: ask.id });
  await run(app.db, "update runs set status='running' where id=?", code.id);
  return { app, thread, ask, code };
}

describe("delegated coding chains", () => {
  it.each([
    { fromBranches: { api: "feature/refund" }, branchNames: { web: "fix/refund" } },
    { branches: { api: { branch: "feature/refund" }, web: { branch: "fix/refund" } }, fetch: false, othersWork: true },
  ])("uses the original checkout targets on retry after checkout", async targets => {
    const { app, code } = await fixture();
    await run(app.db, "update runs set status='failed', input=? where id=?", JSON.stringify({ task: "退款", repos: ["web", "api"], ...targets }), code.id);
    await codeChainFor(app, await getRun(app, code.id));
    await setRunOutput(app, code.id, { worktrees: ["web", "api"].map(space => ({ space, path: "work/" + space, branch: "fix/refund", base: "h" })) });
    expect((await retryRun(app, code.id)).input).toMatchObject({ continueFrom: code.id, ...targets });
  });

  it("reopens a failed first checkout without carrying over failure notices or duplicating a live round", async () => {
    const { app, code, ask } = await fixture();
    const chain = (await codeChainFor(app, code))!;
    await run(app.db, "update runs set status='cancelled' where id=?", code.id);
    await setRunOutput(app, code.id, { checkoutPending: true, stoppedByOwner: "暂停" });
    await trySettleCodeChain(app, code.id);
    expect((await getRun(app, code.id)).output.codeResultMessageId).toBeTruthy();
    const review = await createRun(app, { userId: "owner", kind: "review", title: "确认", input: { codeRunId: code.id } });
    await expect(retryRun(app, code.id)).rejects.toMatchObject({ status: 409 });
    await run(app.db, "update runs set status='cancelled' where id=?", review.id);
    const again = await retryRun(app, code.id);
    expect(again).toMatchObject({ id: code.id, status: "queued", output: { codeChain: chain } });
    expect(again.output.stoppedByOwner).toBeUndefined();
    expect(again.output.codeResultMessageId).toBeUndefined();
    expect((await getRun(app, ask.id)).output.codeChain).toEqual(chain);
    await run(app.db, "update runs set status='failed' where id=?", code.id);
    await createRun(app, { userId: "owner", kind: "code", title: "继续", input: { continueFrom: code.id } });
    await expect(retryRun(app, code.id)).rejects.toMatchObject({ status: 409 });
  });

  it("builds the first round from the parent ask and remembers the lark topic", async () => {
    const { app, ask, code } = await fixture();
    const chain = (await codeChainFor(app, await getRun(app, code.id)))!;
    expect(chain).toMatchObject({ askRunId: ask.id, round: 1, rounds: [code.id], larkKey: "oc_chat#topic" });
    // Saved on both runs; the ask run is what later rounds and tools look up.
    expect((await codeChainRounds(app, ask.id)).map((r) => r.id)).toEqual([code.id]);
  });

  it("queues the next round on the same ask with the reviewer's request and the coder session", async () => {
    const { app, code } = await fixture();
    let chain = (await codeChainFor(app, await getRun(app, code.id)))!;
    await setRunOutput(app, code.id, { worktrees: [{ space: "r1", path: "/tmp/wt", branch: "b", base: "h" }], coderSessionId: "sess-1" });
    const next = (await queueNextCodeRound(app, chain, "评审：这里要改", { resumeSessionId: "sess-1" }))!;
    expect(next.chain.round).toBe(2);
    const r = await getRun(app, next.run.id);
    expect(r.parentId).toBe(chain.askRunId);
    expect(r.input).toMatchObject({ continueFrom: code.id, resumeSessionId: "sess-1", repos: ["personal"] });
    expect(r.input.task).toContain("评审：这里要改");
    expect((await codeChainRounds(app, chain.askRunId)).map((x) => x.id)).toEqual([code.id, r.id]);
  });

  it("keeps the delegation initiator on historical children, manual rounds and resplits", async () => {
    const { app, code } = await fixture();
    const member = (await createUser(app, { name: "成员 A", id: "member-a" })).id;
    await run(app.db, "update runs set user_id=?,status='done' where id=?", member, code.id);
    const review = await createRun(app, { userId: await runUser(app, code.id), kind: "review", title: "评审", parentId: code.id });
    await run(app.db, "update runs set user_id=null where id=?", review.id);
    expect(await runUser(app, review.id)).toBe(member);
    const chain = (await codeChainFor(app, code))!;
    const next = (await queueNextCodeRound(app, chain, "继续", { manual: true }))!.run;
    expect(await runUser(app, next.id)).toBe(member);
    // On old rounds the parent is the coordinating ask, while continueFrom identifies the delegation.
    await run(app.db, "update runs set user_id=null where id=?", next.id);
    expect(await runUser(app, next.id)).toBe(member);
    await setRunOutput(app, next.id, { reviewPlan: {} });
    const split = await requestSplit(app, next.id, { userId: "owner" });
    expect(await runUser(app, split.id)).toBe(member);
  });

  it("stops queuing automatic rounds after the limit, and never while waiting for the owner", async () => {
    const { app, code } = await fixture();
    // The limit is a setting (agents.autoAdvance.codeRounds).
    app.config.agents.autoAdvance = { ...app.config.agents.autoAdvance, codeRounds: 4 };
    const MAX_AUTO_ROUNDS = maxCodeRounds(app);
    let chain = (await codeChainFor(app, await getRun(app, code.id)))!;
    await setRunOutput(app, code.id, { coderSessionId: "s" });
    let prev = code.id;
    // Round 1 exists; rounds up to the limit are queued automatically, the next attempt stops.
    for (let i = 2; i <= MAX_AUTO_ROUNDS + 1; i++) {
      const next = await queueNextCodeRound(app, chain, `第 ${i} 轮意见`, { resumeSessionId: "s" });
      if (i <= MAX_AUTO_ROUNDS) expect(next).not.toBeNull();
      else expect(next).toBeNull();
      if (next) {
        chain = next.chain;
        prev = next.run.id;
        await setRunOutput(app, prev, { coderSessionId: "s" });
        await run(app.db, "update runs set status='done' where id=?", prev);
      }
    }
    expect(chain.round).toBe(MAX_AUTO_ROUNDS);
    expect(await queueNextCodeRound(app, { ...chain, awaitingUser: true }, "x")).toBeNull();
  });
  it("continues round four through the tool and hands the concurrent request to the same round", async () => {
    const { app, code, ask } = await fixture();
    let chain = (await codeChainFor(app, await getRun(app, code.id)))!;
    for (let round = 2; round <= 3; round++) {
      chain = (await queueNextCodeRound(app, chain, "修改", { resumeSessionId: "coder-session" }))!.chain;
      await setRunOutput(app, chain.lastCodeRunId!, { coderSessionId: "coder-session", verdict: "changes-requested", review: "两处待修复" });
      await run(app.db, "update runs set status='done' where id=?", chain.lastCodeRunId!);
    }
    await settleCodeChain(app, chain.lastCodeRunId!);
    expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: true, waitReason: "auto-limit" });
    const ctx = { userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    const results = await Promise.all(["修复评审的问题", "补充退款验证"].map(task => callTool(ctx, "continue_code_run", { run_id: chain.lastCodeRunId, task })));
    expect(results.every(result => !result.isError)).toBe(true);
    expect(results.filter(result => result.text.includes("已交给第 4 轮"))).toHaveLength(1);
    const latest = await getRun(app, ((await getRun(app, ask.id)).output.codeChain as typeof chain).lastCodeRunId!);
    expect(latest.input).toMatchObject({ round: 4, continueFrom: code.id, resumeSessionId: "coder-session" });
    expect((await getRun(app, ask.id)).output.codeChain).toMatchObject({ awaitingUser: false, round: 4 });
    expect(latest.output.notes).toMatchObject([{ acceptedInRound: true }]);
    expect([latest.input.task, ...(latest.output.notes as { text: string }[]).map(note => note.text)]).toEqual(expect.arrayContaining(["修复评审的问题", "补充退款验证"]));
    await run(app.db, "update runs set status='running' where id=?", latest.id);
    await setRunOutput(app, latest.id, { coderSummary: "已交评审" });
    // In review the request is no longer refused: it is recorded for the next coding turn, no extra round is queued.
    const inReview = await callTool(ctx, "continue_code_run", { run_id: latest.id, task: "再补一项" });
    expect(inReview).toMatchObject({ isError: false, text: expect.stringContaining("在评审中") });
    expect(((await getRun(app, latest.id)).output.notes as { text: string }[]).map(note => note.text)).toContain("再补一项");
    expect(await queueNextCodeRound(app, chain, "自动再试")).toBeNull();
  });

  it("wakes only the originating assistant and returns its answer to the waiting coder", async () => {
    const { app, code, ask, thread } = await fixture();
    await codeChainFor(app, await getRun(app, code.id));
    const shown: string[] = [];
    app.events.on("outlet-ask", a => shown.push(a.id));
    const coder = { userId: "owner", app, runId: code.id, role: "coder", spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    const asked = await callTool(coder, "ask_user", { question: "要保留旧入口吗？", wait_seconds: 0 });
    expect(asked).toMatchObject({ isError: false, text: expect.stringContaining("已交给助手跟进") });
    const id = asked.text.match(/ask\w+/)![0];
    expect(await getAsk(app, id)).toMatchObject({ status: "pending", shownAt: null, toName: "助手" });
    expect(await listAsks(app, { userId: "owner", status: "pending" })).toEqual([]);
    expect((await pendingView(app, "owner")).asks).toEqual([]);
    expect(shown).toEqual([]);
    const [turn] = (await listRuns(app, { kind: "ask" })).filter(r => r.input.handoff);
    expect(turn).toMatchObject({ parentId: ask.id, lane: thread.id, input: { handoff: { kind: "code-tasks", workId: code.id }, denyTools: expect.arrayContaining(["code_git_action"]) } });
    const waiting = waitForAnswer(app, id, 1500);
    const result = await callTool({ ...coder, runId: turn.id, role: "assistant" }, "settle_code_task", { run_id: code.id, action: "answer_question", ask_id: id, note: "保持现有入口。" });
    expect(result).toMatchObject({ isError: false });
    expect(await waiting).toMatchObject({ status: "answered", answer: "保持现有入口。", toName: "助手" });
    expect((await callTool(coder, "wait_answer", { ask_id: id })).text).toContain("保持现有入口");
  });

  it("merges a queued work turn into the result with all unanswered questions, including a finished coder's ask", async () => {
    const { app, code, ask } = await fixture();
    await codeChainFor(app, await getRun(app, code.id));
    const coder = { userId: "owner", app, runId: code.id, role: "coder", spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    const turns = async () => (await listRuns(app, { kind: "ask" })).filter(r => r.input.handoff);
    const first = await callTool(coder, "ask_user", { question: "退款是否兼容旧订单？", wait_seconds: 0 });
    expect(await turns()).toHaveLength(1);
    const queued = (await turns())[0].id;
    await run(app.db, "update runs set status='done' where id=?", code.id);
    const second = await callTool(coder, "ask_user", { question: "退款可否拆成两次？", wait_seconds: 0 });
    expect(await turns()).toHaveLength(1);
    expect(await trySettleCodeChain(app, code.id)).toBe(true);
    expect(await turns()).toMatchObject([{ id: queued, parentId: ask.id, input: { handoff: { kind: "code", runId: code.id } } }]);
    const records = await Promise.all(((await turns())[0].input.messageIds as string[]).map(async id => (await one(app.db, "select text from messages where id=?", id))?.text));
    expect(records).toEqual([expect.stringContaining("退款是否兼容旧订单？")]);
    expect(records[0]).toContain("退款可否拆成两次？");
    const id = first.text.match(/ask\w+/)![0];
    expect(second.isError).toBe(false);
    const result = await callTool({ ...coder, runId: queued, role: "assistant" }, "settle_code_task", { run_id: code.id, action: "answer_question", ask_id: id, note: "兼容旧订单。" });
    expect(result.isError).toBe(false);
    const next = (await queueNextCodeRound(app, (await codeChainFor(app, await getRun(app, code.id)))!, "继续退款", { manual: true }))!;
    expect(await codeQuestionAnswers(app, code.id, next.run.id)).toContain("兼容旧订单。");
  });

  it("waits for the running handoff before handing off the terminal result", async () => {
    const { app, code } = await fixture();
    await codeChainFor(app, await getRun(app, code.id));
    const coder = { userId: "owner", app, runId: code.id, role: "coder", spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    const turns = async () => (await listRuns(app, { kind: "ask" })).filter(r => r.input.handoff);
    await callTool(coder, "ask_user", { question: "保留原入口吗？", wait_seconds: 0 });
    const [handoff] = await turns();
    await run(app.db, "update runs set status='running' where id=?", handoff.id);
    await callTool(coder, "ask_user", { question: "需要兼容旧订单吗？", wait_seconds: 0 });
    await run(app.db, "update runs set status='done' where id=?", code.id);
    await trySettleCodeChain(app, code.id);
    expect(await turns()).toHaveLength(1);
    await run(app.db, "update runs set status='done' where id=?", handoff.id);
    await finishCodeAssistantTurn(app, handoff);
    expect((await turns()).filter(r => r.status === "queued")).toMatchObject([{ input: { handoff: { kind: "code", runId: code.id } } }]);
  });

  it("only the originating or report conversation can withdraw old questions or relay a rewritten one", async () => {
    const { app, code } = await fixture();
    await codeChainFor(app, await getRun(app, code.id));
    const other = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const unrelated = await createThread(app, { spaceId: "personal", channel: "cli", userId: "owner" });
    const caller = async (conversationId: string) => ({ userId: "owner", app, runId: (await createRun(app, { userId: "owner", kind: "ask", title: "问答", input: { conversationId } })).id, role: "assistant", spaceId: "personal", spaces: null, tools: null, actor: "agent" as const });
    const legacy = await createAsk(app, { userId: "owner", runId: code.id, question: "旧提问", context: { afterReply: true } });
    expect((await callTool(await caller(unrelated.id), "withdraw_ask", { ask_id: legacy.id })).isError).toBe(true);
    expect(await followOwner(app, code.id, other.id, "owner")).toBe(true);
    const assistant = await caller(other.id);
    expect((await callTool(assistant, "withdraw_ask", { ask_id: legacy.id })).isError).toBe(false);
    expect((await getAsk(app, legacy.id)).status).toBe("cancelled");
    const asked = await callTool({ ...assistant, runId: code.id, role: "coder" }, "ask_user", { question: "内部冲突细节只给助手。", wait_seconds: 0 });
    const id = asked.text.match(/ask\w+/)![0];
    const relay = { run_id: code.id, action: "ask_owner", ask_id: id, note: "原需求没有定过。", question: "旧订单是否也按新规则计算退款？", options: ["一起改", "只改新订单"] };
    expect((await callTool(assistant, "settle_code_task", relay)).isError).toBe(false);
    expect((await callTool(assistant, "settle_code_task", relay)).isError).toBe(false);
    const cards = await listAsks(app, { userId: "owner", status: "pending" });
    expect(cards).toMatchObject([{ handler: "code-question", conversationId: other.id, question: relay.question }]);
    await answerAsk(app, cards[0].id, { choice: 1, by: "owner" });
    expect(await getAsk(app, id)).toMatchObject({ status: "answered", answer: "只改新订单" });
  });
});

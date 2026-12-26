import { work } from "./code-loop-fixture.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { addTask, lastRound, listTasks, ownerQuestionText, recordCheckpoint, retryTask, setWorkState, settleCodingRound, updateTask, waitingText, workState } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { reconcileWaiting, settleTask } from "../../../src/loops/coding/code-loop.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { recordReview, roundFindings } from "../../../src/loops/coding/review/review.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("a delegation driven by tasks", () => {

  it("gives what held the coder up to the assistant that started the work at once, never as the owner's question, and holds it to what it may decide", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const sync = await addTask(app, r.id, { title: "同步远端最新代码", kind: "build" }, "coder");
      const scope = await addTask(app, r.id, { title: "存量订单怎么算", kind: "build", state: "owner", question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] }, "coder");
      const coder: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
      const block = async () => {
        await updateTask(app, r.id, sync.seq, { state: "coding", coderRun: r.id });
        return callTool(coder, "report_task", { task: `T${sync.seq}`, kind: "blocked", reason: "Git 目录只读，fetch 写不了 FETCH_HEAD" });
      };
      expect((await block()).text).toContain("发起交办的助手");
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "assistant", options: [] });
      // Woken now, while the round goes on; a second report does not queue a second turn.
      const wakes = async () => (await all<{ input: string }>(app.db, "select input from runs where kind = 'ask' and json_extract(input, '$.handoff.kind') = 'code-tasks'")).map((x) => JSON.parse(x.input));
      expect(await wakes()).toHaveLength(1);
      expect((await wakes())[0]).toMatchObject({ conversationId: t.id, handoff: { workId: r.id }, denyTools: expect.arrayContaining(["continue_code_run"]) });
      const waiting = await waitingText(app, r.id);
      expect(waiting.split("## 在等本人决定")[0]).toContain("同步远端最新代码");
      expect(waiting.split("## 在等本人决定")[1]).toContain("存量订单");
      expect((await listAsks(app, { status: "pending" })).some((a) => a.question.includes("同步远端最新代码"))).toBe(false);
      // An owner question without options is not one: the coder is told to use blocked.
      await updateTask(app, r.id, scope.seq, { state: "coding", coderRun: r.id });
      expect((await callTool(coder, "report_task", { task: `T${scope.seq}`, kind: "owner", reason: "缺后端字段", question: "请后端补审核时间" })).isError).toBe(true);
      await updateTask(app, r.id, scope.seq, { state: "owner" });

      const handoff = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "看结果", input: { conversationId: t.id, handoff: { kind: "code-tasks", runId: r.id, workId: r.id } } });
      const assistant: ToolContext = { app, runId: handoff.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const settle = (ctx: ToolContext, seq: number, action: string, note: string, extra: Record<string, unknown> = {}) => callTool(ctx, "settle_code_task", { run_id: r.id, task: `T${seq}`, action, note, ...extra });
      // Not its decision to make.
      expect((await settle(assistant, scope.seq, "retry", "按新口径")).text).toContain("在等本人决定");
      // Its own: done again twice at most, then only the owner (with options) or not at all.
      for (const n of [1, 2]) {
        const done = await settle(assistant, sync.seq, "retry", `第 ${n} 次：宿主开始前已经拉过，HEAD 就是最新`);
        expect(done.text).toContain("回到待做");
        expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "todo", attempts: 0, answer: null });
        expect((await listTasks(app, r.id))[0].notes.at(-1)).toMatchObject({ by: "assistant", kind: "assistant" });
        await block();
      }
      expect((await settle(assistant, sync.seq, "retry", "再试一次")).text).toContain("重做过 2 次");
      expect((await settle(assistant, sync.seq, "owner", "常驻服务器上要本人登录一次")).isError).toBe(true);
      expect((await settle(assistant, sync.seq, "owner", "查过：只读的是常驻服务器的 Git 目录", { question: "要不要在常驻服务器上放开工作区的 Git 目录写权限？", options: ["放开", "保持只读，由宿主提交"] })).isError).toBe(false);
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "owner", options: ["放开", "保持只读，由宿主提交"] });
      expect((await listAsks(app, { status: "pending" })).find((a) => a.question.includes("同步远端最新代码"))!.question).toContain("放开工作区的 Git 目录写权限");

      // The owner's own answer in the conversation is relayed.
      const said = "msg_owner";
      await run(app.db, "insert into messages(id, conversation_id, role, text, created_at) values(?,?,?,?,?)", said, t.id, "user", "存量按新口径", new Date().toISOString());
      const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "回答", input: { conversationId: t.id, messageIds: [said] } });
      expect((await settle({ ...assistant, runId: turn.id } as ToolContext, scope.seq, "retry", "本人说：存量按新口径")).isError).toBe(false);
      expect((await listTasks(app, r.id))[1]).toMatchObject({ state: "todo", answer: "本人说：存量按新口径" });

      // Once the card is out the work waits for the owner: a background turn does not answer it for them,
      // whatever earlier words it quotes.
      await updateTask(app, r.id, scope.seq, { state: "owner" });
      expect((await settle(assistant, scope.seq, "retry", "恢复既定口径，继续修复", { existing_authorization: "此前本人已明确：存量按新口径" })).isError).toBe(true);
      expect((await settle(assistant, scope.seq, "skip", "先不做")).isError).toBe(true);
      expect((await listTasks(app, r.id))[1].state).toBe("owner");
    } finally {
      app.db.close();
    }
  });

  it("gives a question the coder has for the owner to the assistant first; the owner is asked only when it passes it on, and then waited for", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const test = await addTask(app, r.id, { title: "旧测试断言离页后仍发请求", kind: "fix" }, "coder");
      const scope = await addTask(app, r.id, { title: "存量订单怎么算", kind: "build" }, "coder");
      for (const x of [test, scope]) await updateTask(app, r.id, x.seq, { state: "coding", coderRun: r.id });
      const coder: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
      const cards = async () => (await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-task");
      const wakes = () => all<{ id: string }>(app.db, "select id from runs where kind = 'ask' and json_extract(input, '$.handoff.kind') = 'code-tasks'");
      const options = ["按新行为改写这个用例", "删掉这个用例"];
      const said = await callTool(coder, "report_task", { task: `T${test.seq}`, kind: "owner", reason: "旧用例断言的是要修的缺陷", question: "这个失败的断言怎么处理？", options });
      expect(said.text).toContain("发起交办的助手");
      // The assistant has it, with the coder's question and options; no card, and it is woken now.
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "assistant", options });
      expect((await listTasks(app, r.id))[0].question).toContain("这个失败的断言怎么处理？");
      expect(await cards()).toHaveLength(0);
      expect(await wakes()).toHaveLength(1);
      await callTool(coder, "report_task", { task: `T${scope.seq}`, kind: "owner", reason: "需求没写存量订单", question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] });
      // The round ends: still no card for either, nothing waits on the owner.
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      expect(await cards()).toHaveLength(0);

      const handoff = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "修改项等助手处理", input: { conversationId: t.id, handoff: { kind: "code-tasks", runId: r.id, workId: r.id } } });
      const assistant: ToolContext = { app, runId: handoff.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const settle = (seq: number, action: string, note: string, extra: Record<string, unknown> = {}) => callTool(assistant, "settle_code_task", { run_id: r.id, task: `T${seq}`, action, note, ...extra });
      // What the requirement already settles, the assistant decides itself: the owner is never asked.
      expect((await settle(test.seq, "retry", "需求要离页不再发请求：按新行为改写这个用例")).isError).toBe(false);
      expect((await listTasks(app, r.id))[0].state).toBe("todo");
      expect((await listAsks(app, {})).filter((a) => a.handler === "code-task")).toHaveLength(0);
      // A business choice it cannot make goes to the owner, once, as a card.
      expect((await settle(scope.seq, "owner", "需求和之前的对话都没提存量订单", { question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] })).isError).toBe(false);
      expect((await listTasks(app, r.id))[1].state).toBe("owner");
      expect(await cards()).toHaveLength(1);
      // From then on it waits for the owner: no background turn answers it, the card stays.
      expect((await settle(scope.seq, "retry", "按新口径")).isError).toBe(true);
      expect((await listTasks(app, r.id))[1].state).toBe("owner");
      expect(await cards()).toHaveLength(1);
      // The owner answers in the conversation and the assistant relays it: the card closes saying so.
      await run(app.db, "insert into messages(id, conversation_id, role, text, created_at) values(?,?,?,?,?)", "msg_owner", t.id, "user", "存量按新口径", new Date().toISOString());
      const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "回答", input: { conversationId: t.id, messageIds: ["msg_owner"] } });
      expect((await callTool({ ...assistant, runId: turn.id } as ToolContext, "settle_code_task", { run_id: r.id, task: `T${scope.seq}`, action: "retry", note: "本人说：存量按新口径" })).isError).toBe(false);
      const closedCard = (await listAsks(app, {})).find((a) => a.handler === "code-task")!;
      expect(closedCard).toMatchObject({ status: "cancelled" });
      expect(closedCard.result).toContain("已由助手转达你在对话里的回答");
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("asks the owner directly what the coder cannot decide when no assistant started the work", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "网页交办", input: { task: "退款", repos: ["personal"], taskMode: true, round: 1 }, userId: OWNER });
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const x = await addTask(app, r.id, { title: "存量订单怎么算", kind: "build" }, "coder");
      await updateTask(app, r.id, x.seq, { state: "coding", coderRun: r.id });
      const coder: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
      expect((await callTool(coder, "report_task", { task: `T${x.seq}`, kind: "owner", reason: "需求没写", question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] })).text).toContain("交给本人");
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "owner", question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] });
      // review-lead's question too.
      await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "major", title: "运费退不退", detail: "", suggestion: "定口径", evidence: [], confidence: "high" },
      ] });
      const [f] = await roundFindings(app, r.id, 1);
      const { tasksFromRuling } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const [lead] = await tasksFromRuling(app, r.id, [f], { by: "host", owner: { [String(f.id)]: { question: "运费退不退？", options: ["退", "不退"] } } });
      expect(lead).toMatchObject({ state: "owner", question: "运费退不退？", options: ["退", "不退"] });
    } finally {
      app.db.close();
    }
  });

  it("hands review-lead's questions to the assistant, which settles them, turns down fixes the work does not need and adds what it misses; only what it passes on reaches the owner", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "major", title: "存量订单的口径没定", detail: "", suggestion: "定口径", evidence: [], confidence: "high" },
        { severity: "minor", title: "退款函数改成类", detail: "", suggestion: "改成 RefundService", evidence: [], confidence: "medium" },
        { severity: "major", title: "部分退款的金额精度", detail: "", suggestion: "按分计算", evidence: [], confidence: "high" },
      ] });
      const [f1, f2, f3] = await roundFindings(app, r.id, 1);
      const { tasksFromRuling } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      const [scope, style, money] = await tasksFromRuling(app, r.id, [f1, f2, f3], { by: "host", owner: { [String(f1.id)]: { question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] } } });
      const cards = async () => (await listAsks(app, { status: "pending" })).filter((a) => a.handler === "code-task");
      // review-lead's question waits on the assistant, with the lead's question and options; no card.
      expect(scope).toMatchObject({ state: "assistant", options: ["旧口径", "新口径"] });
      expect(scope.question).toContain("评审负责人认为要本人决定：存量订单按哪个口径？");
      expect(await cards()).toHaveLength(0);
      expect([style.state, money.state]).toEqual(["todo", "todo"]);

      const handoff = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "修改项等助手处理", input: { conversationId: t.id, handoff: { kind: "code-tasks", runId: r.id, workId: r.id } } });
      const assistant: ToolContext = { app, runId: handoff.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const settle = (extra: Record<string, unknown>) => callTool(assistant, "settle_code_task", { run_id: r.id, ...extra });
      // A fix the work does not need (a preference) is turned down before it is coded; its finding is rejected.
      expect((await settle({ task: `T${style.seq}`, action: "skip", note: "只是写法偏好，需求没要求重构" })).isError).toBe(false);
      expect((await listTasks(app, r.id)).find((x) => x.seq === style.seq)!.state).toBe("wontdo");
      expect((await roundFindings(app, r.id, 1)).find((f) => f.id === f2.id)).toMatchObject({ state: "rejected" });
      // Set aside for later.
      expect((await settle({ task: `T${money.seq}`, action: "later", note: "现在只有整单退款，碰不到部分退款" })).isError).toBe(false);
      // What the requirement asks and nobody does: a new task.
      const added = await settle({ action: "add", title: "已发货的行不计入退款", note: "需求第 1 条：只按未发货的行计算；现在没有哪一项在做" });
      expect(added.isError).toBe(false);
      expect((await listTasks(app, r.id)).at(-1)).toMatchObject({ title: "已发货的行不计入退款", kind: "build", state: "todo" });
      expect((await settle({ action: "add", note: "缺标题" })).isError).toBe(true);
      // The business choice: passed on, and only now a card.
      expect((await settle({ task: `T${scope.seq}`, action: "owner", note: "需求没写存量订单", question: "存量订单按哪个口径？", options: ["旧口径", "新口径"] })).isError).toBe(false);
      expect(await cards()).toHaveLength(1);
      // review-lead's ruling on a dispute that the owner should decide: the assistant first, too.
      const { ruleDispute } = await import("../../../src/loops/coding/code-loop.ts");
      const disputed = await addTask(app, r.id, { title: "退款要不要记日志", kind: "fix" }, "review-lead");
      await updateTask(app, r.id, disputed.seq, { state: "disputed" });
      await ruleDispute(app, r.id, disputed.seq, { decision: "owner", note: "需求没写", question: "退款要记审计日志吗？", options: ["记", "不记"] });
      expect((await listTasks(app, r.id)).find((x) => x.seq === disputed.seq)).toMatchObject({ state: "assistant", options: ["记", "不记"] });
      expect(await cards()).toHaveLength(1);
      // The lead's reasons the assistant turned down show to the reviews.
      const { taskList } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
      expect(await taskList(app, r.id)).toContain("助手驳回：只是写法偏好");
    } finally {
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("gives a part the assistant set aside back to it when review-lead raises it again, and to the owner after the second time", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await setWorkState(app, r.id, { budget: 1, until: 1 });
      const raise = async (round: number, follows?: number) => {
        await recordReview(app, { codeRunId: r.id, round, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
          { severity: "major", title: `第 ${round} 次：并发退款要加锁`, detail: "", suggestion: "加锁", evidence: [], confidence: "high" },
        ] });
        const [f] = await roundFindings(app, r.id, round);
        const { tasksFromRuling } = await import("../../../src/loops/coding/tasks/code-tasks.ts");
        return (await tasksFromRuling(app, r.id, [f], { by: "host", ...(follows ? { follows: { [String(f.id)]: follows } } : {}) }))[0];
      };
      {
        // First time: a plain fix, coded unless the assistant turns it down.
        const first = await raise(1);
        expect(first.state).toBe("todo");
        await settleTask(app, r.id, first.seq, { action: "skip", text: "只有单人操作，碰不到并发", ownerWords: false }, "assistant");
        // Raised again on the same part: back to the assistant, not coded behind its back.
        const second = await raise(2, first.seq);
        expect(second.state).toBe("assistant");
        expect(second.question).toContain("你之前已经驳回或放下过这一处 1 次");
        await settleTask(app, r.id, second.seq, { action: "later", text: "仍然碰不到", ownerWords: false }, "assistant");
        // A third time: the assistant has set it aside twice, so the owner decides.
        const third = await raise(3, second.seq);
        expect(third).toMatchObject({ state: "owner", options: ["照评审的意见改", "不改"] });
        expect(third.question).toContain("助手已经 2 次驳回或放下这一处");
      }
    } finally {
      app.db.close();
    }
  });

  it("at start closes cards of tasks no longer waiting on the owner and wakes the assistant for its own", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const x = await addTask(app, r.id, { title: "补审核时间", kind: "build", state: "owner", question: "缺后端字段", options: ["等", "不做"] }, "coder");
      const card = await createAsk(app, { runId: r.id, conversationId: t.id, userId: OWNER, question: "补审核时间？", options: [{ label: "等" }], context: { handler: "code-task", workId: r.id, seq: x.seq } });
      await setWorkState(app, r.id, { asks: { [String(x.seq)]: card.id } });
      // An upgrade moved it to the assistant (db migration).
      await run(app.db, "update code_tasks set state = 'assistant' where work_id = ? and seq = ?", r.id, x.seq);
      expect(await reconcileWaiting(app)).toEqual({ closed: 1, woken: 1, moved: 0 });
      expect((await listAsks(app, {})).find((a) => a.id === card.id)!.status).toBe("cancelled");
      // Again: nothing left to close, and the turn already queued takes it.
      expect(await reconcileWaiting(app)).toEqual({ closed: 0, woken: 0, moved: 0 });
      // Started on the web, no assistant: the owner gets it, with a card.
      const web = await createRun(app, { kind: "code", spaceId: "personal", title: "网页交办", input: { task: "退款", repos: ["personal"], taskMode: true }, userId: OWNER });
      await run(app.db, "update runs set status = 'done', output = json_set(coalesce(output, '{}'), '$.verdict', 'awaiting-assistant') where id = ?", web.id);
      const y = await addTask(app, web.id, { title: "运费按比例退", kind: "build", state: "assistant", question: "改了 3 次没过" }, "coder");
      expect(await reconcileWaiting(app)).toEqual({ closed: 0, woken: 0, moved: 1 });
      expect((await listTasks(app, web.id))[0]).toMatchObject({ seq: y.seq, state: "owner", options: ["按原来的要求再做一次"] });
      expect((await listAsks(app, { status: "pending" })).some((a) => a.question.includes("运费按比例退"))).toBe(true);
      expect((await lastRound(app, web.id)).output.verdict).toBe("awaiting-owner");
      // Pushed since: the card closes and the task no longer waits on anyone.
      await setRunOutput(app, web.id, { appliedAt: new Date().toISOString() });
      expect((await reconcileWaiting(app)).closed).toBe(1);
      // Never decided: set aside for the next delegation on the branch, not dropped.
      expect((await listTasks(app, web.id))[0]).toMatchObject({ state: "wontdo", origin: { later: true } });
      expect((await listAsks(app, { status: "pending" })).some((a) => a.question.includes("运费按比例退"))).toBe(false);
    } finally {
      // The owner's card is shown after an import or two; let it land before the database closes.
      await new Promise((resolve) => setTimeout(resolve, 100));
      app.db.close();
    }
  });

  it("lets the assistant start rounds for what it settles only within the budget", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const x = await addTask(app, r.id, { title: "运费按比例退", kind: "build" }, "coder");
      for (let i = 0; i < 3; i++) await retryTask(app, r.id, x.seq, { by: "verify", kind: "verify", text: `第 ${i + 1} 次没过` });
      expect((await listTasks(app, r.id))[0]).toMatchObject({ state: "assistant", attempts: 3 });
      // Budget used up (one round): the retry waits for the owner to say go on.
      await setWorkState(app, r.id, { budget: 1, until: 1 });
      expect(await settleTask(app, r.id, x.seq, { action: "retry", text: "先只改运费的计算", ownerWords: false }, "assistant")).toBeNull();
      expect((await listTasks(app, r.id))[0].state).toBe("todo");
      expect((await lastRound(app, r.id)).id).toBe(r.id);
    } finally {
      app.db.close();
    }
  });

  it("goes past the rounds the coder guessed while a round still finishes tasks, and holds to a number the owner gave", async () => {
    const app = await testApp();
    try {
      const started = async (title: string) => {
        const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
        const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
        const r = await createRun(app, { kind: "code", spaceId: "personal", title, input: { task: title, repos: ["personal"], taskMode: true, round: 1 }, parentId: ask.id, userId: OWNER });
        await codeChainFor(app, r);
        await run(app.db, "update runs set status = 'done' where id = ?", r.id);
        const done = await addTask(app, r.id, { title: "退款金额按行算", kind: "build" }, "coder");
        await updateTask(app, r.id, done.seq, { state: "done" });
        const x = await addTask(app, r.id, { title: "运费按比例退", kind: "build" }, "coder");
        for (let i = 0; i < 3; i++) await retryTask(app, r.id, x.seq, { by: "verify", kind: "verify", text: `第 ${i + 1} 次没过` });
        return { id: r.id, done: done.seq, waiting: x.seq };
      };
      const retry = (w: { id: string; waiting: number }) => settleTask(app, w.id, w.waiting, { action: "retry", text: "先只改运费的计算", ownerWords: false }, "assistant");
      // The round finished a task that stands: the coder's guess of one round is not a reason to stop and ask.
      const moving = await started("退款改造");
      await recordCheckpoint(app, moving.id, [], moving.id, [moving.done], "第 1 轮：T1", { personal: "a".repeat(40) });
      await setWorkState(app, moving.id, { budget: 1, budgetBy: "coder", until: 1 });
      await retry(moving);
      expect(await workState(app, moving.id)).toMatchObject({ until: 2, budget: 1 });
      // A round that finished nothing does not earn another by itself.
      const stuck = await started("发票导出");
      await setWorkState(app, stuck.id, { budget: 1, budgetBy: "coder", until: 1 });
      expect(await retry(stuck)).toBeNull();
      expect((await workState(app, stuck.id)).until).toBe(1);
      // The owner said how many rounds: that number holds, whatever the round did.
      const fixed = await started("对账报表");
      await recordCheckpoint(app, fixed.id, [], fixed.id, [fixed.done], "第 1 轮：T1", { personal: "b".repeat(40) });
      await setWorkState(app, fixed.id, { budget: 1, budgetBy: "owner", until: 1 });
      expect(await retry(fixed)).toBeNull();
      expect((await workState(app, fixed.id)).until).toBe(1);
      // And not for ever: after `codeRoundsMax` rounds since the owner last had a say it stops to ask.
      app.config.agents.autoAdvance.codeRoundsMax = 1;
      const capped = await started("库存同步");
      await recordCheckpoint(app, capped.id, [], capped.id, [capped.done], "第 1 轮：T1", { personal: "c".repeat(40) });
      await setWorkState(app, capped.id, { budget: 1, budgetBy: "coder", until: 1 });
      expect(await retry(capped)).toBeNull();
      expect((await workState(app, capped.id)).until).toBe(1);
    } finally {
      app.db.close();
    }
  });

  it("keeps a coder that stops after one task going in the same session until the round's tasks are done", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks", FAKE_ONE_PER_TURN: "1" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-loop-keep-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r1 = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true, maxRounds: 1 }, userId: OWNER });
      for (const title of ["退款只算未发货的行", "运费按比例退", "补退款说明"]) await addTask(app, r1.id, { title, kind: "build" }, "coder");
      await work(app, r1.id);
      // The three the round was given (the review may add its own after).
      expect((await listTasks(app, r1.id)).slice(0, 3).map((t) => [t.state, t.attempts])).toEqual([["done", 0], ["done", 0], ["done", 0]]);
      const said = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'status'", r1.id)).map((e) => JSON.parse(e.data).text as string);
      expect(said.filter((t) => t.includes("这一轮还有项没做"))).toHaveLength(2);
    } finally {
      await server.close();
      app.db.close();
    }
  }, 120_000);

  it("leaves a task a round did not get to as it was, and gives it to the assistant after three such rounds", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true }, userId: OWNER });
      const t = await addTask(app, r.id, { title: "运费按比例退", doneWhen: "部分退款时运费按金额比例退", kind: "build" }, "coder");
      for (const round of [1, 2, 3]) {
        await updateTask(app, r.id, t.seq, { state: "coding", coderRun: r.id });
        await settleCodingRound(app, r.id, r.id, [], round);
        expect((await listTasks(app, r.id))[0]).toMatchObject({ state: round < 3 ? "todo" : "owner", attempts: 0 });
      }
      // Started on the web: no assistant, so the owner gets it, with something to answer.
      const stuck = (await listTasks(app, r.id))[0];
      expect(stuck.options).toEqual(["按原来的要求再做一次"]);
      expect(stuck.question).toContain("连续 3 轮");
      // What the owner (or the assistant) reads has the task in full, not a cut-off line.
      const text = await ownerQuestionText(app, stuck);
      expect(text).toContain("**完成标准**\n部分退款时运费按金额比例退");
      expect(text).toContain("第 3 轮编码 Agent 停下时还没做这一项");
      // A try that failed verification still counts.
      await updateTask(app, r.id, t.seq, { state: "todo", origin: {} });
      for (let i = 0; i < 3; i++) await retryTask(app, r.id, t.seq, { by: "verify", kind: "verify", text: `第 ${i + 1} 次：部分退款时运费还是全退` });
      const failed = (await listTasks(app, r.id))[0];
      expect(failed).toMatchObject({ state: "owner", attempts: 3 });
      expect(await ownerQuestionText(app, failed)).toContain("第 3 次：部分退款时运费还是全退");
    } finally {
      app.db.close();
    }
  });

  it("gives the assistant's words on how to go on to the next round as instructions, and makes a task only of a new change", async () => {
    const app = await testApp();
    try {
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await setRunOutput(app, r.id, { coderSummary: "做完了 T1" });
      await addTask(app, r.id, { title: "运费按比例退", kind: "build" }, "coder");
      const assistant: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const said = await callTool(assistant, "continue_code_run", { run_id: r.id, task: "接着推进，浏览器环境已经装好了" });
      expect(said.text).toContain("作为这一轮的交代");
      expect(await listTasks(app, r.id)).toHaveLength(1);
      const next = await lastRound(app, r.id);
      expect(next.id).not.toBe(r.id);
      expect(String(next.input.roundNotes)).toContain("浏览器环境已经装好了");
      // A new change of its own is a task.
      await run(app.db, "update runs set status = 'done' where id = ?", next.id);
      expect((await callTool(assistant, "continue_code_run", { run_id: r.id, task: "退款单要显示退款原因", new_item: true })).text).toContain("已记成修改项");
      expect((await listTasks(app, r.id)).map((x) => x.title)).toContain("退款单要显示退款原因");
    } finally {
      app.db.close();
    }
  });

  it("keeps the AI the owner switched task-driven work to for the rounds after it", async () => {
    const app = await testApp();
    try {
      app.config.agents.profiles.push({ id: "other", name: "other", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await setRunOutput(app, r.id, { coderSummary: "做完了 T1" });
      await addTask(app, r.id, { title: "运费按比例退", kind: "build" }, "coder");
      const assistant: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const execution = { profile: "other", source: "user", reason: "本人说原来的一直排队，换一个" };
      const said = await callTool(assistant, "continue_code_run", { run_id: r.id, task: "换个 AI 接着做", execution });
      expect(said.text).toContain("编码改用 other");
      const next = await lastRound(app, r.id);
      expect(next.id).not.toBe(r.id);
      expect(next.input.execution).toMatchObject({ profile: "other" });
      // The round after it (a new item, no execution given) stays on it.
      await run(app.db, "update runs set status = 'done' where id = ?", next.id);
      await setRunOutput(app, next.id, { coderSummary: "做完了" });
      await callTool(assistant, "continue_code_run", { run_id: r.id, task: "退款单要显示退款原因", new_item: true });
      const third = await lastRound(app, r.id);
      expect(third.id).not.toBe(next.id);
      expect(third.input.execution).toMatchObject({ profile: "other" });
    } finally {
      app.db.close();
    }
  });

  it("switches the AI also when the owner's go-on fixes review findings of task-driven work", async () => {
    const app = await testApp();
    try {
      for (const id of ["first", "other", "checker"]) app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["personal"], taskMode: true, round: 1, execution: { profile: "first", source: "user", reason: "本人指定" } }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      await setRunOutput(app, r.id, { coderSummary: "做完了 T1" });
      await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
        { severity: "major", title: "运费没有按比例退", detail: "", suggestion: "按比例退", evidence: [], confidence: "high" },
      ] });
      const [f] = await roundFindings(app, r.id, 1);
      const assistant: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      // The go-on names the finding to fix and the AI to change to: the round it starts, and those after it, take that AI.
      await callTool(assistant, "continue_code_run", { run_id: r.id, fix: [f.id], task: "原来的模型不可用了，换一个接着改", execution: { profile: "other", source: "user", reason: "原来的不可用" }, review_execution: { profile: "checker", source: "user", reason: "换个评审" } });
      expect(await workState(app, r.id)).toMatchObject({ execution: { profile: "other" }, reviewExecution: { profile: "checker" } });
      const next = await lastRound(app, r.id);
      expect(next.id).not.toBe(r.id);
      expect(next.input.execution).toMatchObject({ profile: "other" });
      expect(next.input.reviewExecution).toMatchObject({ profile: "checker" });
    } finally {
      app.db.close();
    }
  });

  it("keeps the AI named with words for the round going on, or named alone, for the rounds after it", async () => {
    const app = await testApp();
    try {
      app.config.agents.profiles.push({ id: "other", name: "other", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
      const t = await createThread(app, { channel: "web", spaceId: "personal", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "交办", input: { conversationId: t.id } });
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], taskMode: true }, parentId: ask.id, userId: OWNER });
      await codeChainFor(app, r);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const assistant: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: OWNER } as ToolContext;
      const execution = { profile: "other", source: "user", reason: "本人说下一轮换一个" };
      // Words for the round coding now: they go to it, the AI to the rounds after it.
      const said = await callTool(assistant, "continue_code_run", { run_id: r.id, task: "注意运费也要退", when: "now", execution });
      expect(said.text).toContain("编码改用 other");
      expect((await workState(app, r.id)).execution).toMatchObject({ profile: "other" });
      // Only another review AI, nothing else: kept too, no round started.
      const alone = await callTool(assistant, "continue_code_run", { run_id: r.id, review_execution: { profile: "other", source: "user", reason: "评审换一个" } });
      expect(alone.isError).toBe(false);
      expect(alone.text).toContain("评审改用 other");
      expect((await workState(app, r.id)).reviewExecution).toMatchObject({ profile: "other" });
      expect((await lastRound(app, r.id)).id).toBe(r.id);
    } finally {
      app.db.close();
    }
  });

  it("finds the item of earlier work on a branch for a new delegation there", async () => {
    const app = await testApp();
    try {
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: "退款", input: { task: "退款", repos: ["personal"], itemId: "i_refund" }, userId: OWNER });
      await setRunOutput(app, r.id, { appliedAt: new Date().toISOString(), worktrees: [{ space: "personal", path: join(tmpdir(), "gone"), branch: "feat/refund", base: "main", targetBranch: "feat/refund", commits: true }] });
      const { itemOnBranch } = await import("../../../src/loops/coding/review/review-fix.ts");
      expect(await itemOnBranch(app, ["personal"], "origin/feat/refund", OWNER)).toBe("i_refund");
      expect(await itemOnBranch(app, ["personal"], "feat/other", OWNER)).toBeNull();
    } finally {
      app.db.close();
    }
  });
});

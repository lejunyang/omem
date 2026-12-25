import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, createApiToken } from "../../../src/core/users.ts";
import { createThread, getThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { __testHandlers, cancelRun, createRun, getRun, runUser, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { maintainBoards, readBoard } from "../../../src/context/work/work-board.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { acpCatalog } from "../../../src/kernel/agent/backends/catalog.ts";

describe("协同任务板", async () => {
  // The fake agent's prompt usage counts its one prompt (catalog.ts promptUsage).
  const fakeBackend = { id: "fake", name: "假 Agent", command: "fake-acp-agent", promptUsage: "turn" as const };
  acpCatalog.push(fakeBackend);
  const home = mkdtempSync(join(tmpdir(), "omem-board-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    interactiveConcurrency: 5,
    longTasks: { auto: { agentWork: false } }, // Exercise the original coordination turns.
    agents: { default: "fake", workBoard: { concurrency: 2 }, tiers: { strong: { profile: "fake", model: "m2" } },
      profiles: [{ id: "fake", transport: "acp", model: "m1", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
        env: { FAKE_MODE: "board", FAKE_TRAE: "1", FAKE_USAGE: "321",
          FAKE_TOKENS: JSON.stringify({ inputTokens: 40, outputTokens: 7, cachedReadTokens: 30, cachedWriteTokens: 0, totalTokens: 77 }) } }] },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => { stopWorker(); await releaseAll(); await server.close(); acpCatalog.splice(acpCatalog.indexOf(fakeBackend), 1); });
  async function origin(): Promise<ToolContext & { runId: string }> {
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "核对材料", input: { conversationId: thread.id } });
    return { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
  }
  async function dispatch(names: string[], options: { agent?: string; required?: boolean }[] = []) {
    const ctx = await origin();
    const tasks = names.map((name,i) => ({ title: name, goal: "材料编号 " + name, accept: "给出材料 " + name, ...options[i] }));
    const result = await callTool(ctx, "dispatch_work", { title: "分别核对材料", tasks });
    expect(result.isError, result.text).toBe(false);
    return { ctx, id: ctx.runId, tasks: (await readBoard(app, ctx.runId)).tasks };
  }
  const coordinates = (id: string) => all<{ id: string }>(app.db,"select id from runs where parent_id=? and kind='ask' order by created_at",id);
  async function wave(id: string, n: number) {
    await vi.waitFor(async () => expect(await coordinates(id)).toHaveLength(n), { timeout: 45000, interval: 100 });
    const r = await waitForRun(app, (await coordinates(id))[n-1].id);
    expect(r.error).toBeNull();
    return r;
  }
  it("三块限两路并行，收齐一次协调，详情按发起运行授权", async () => {
    const { id, tasks } = await dispatch(["first","second","third"]);
    const r = await wave(id, 1);
    const board = await readBoard(app, id);
    const [a,b,c] = board.tasks.map(t => t.attempts[0]);
    expect(a.startedAt! < b.finishedAt! && b.startedAt! < a.finishedAt!).toBe(true);
    expect(c.startedAt! >= [a.finishedAt!,b.finishedAt!].sort()[0]).toBe(true);
    const message = (await threadMessages(app,board.workConversationId)).find(m => m.meta.board === id)!.text;
    for (const t of tasks) {
      expect(message).toContain("材料报告 " + t.title);
      expect(message).toContain(t.accept);
    }
    expect(r.input.lane ?? r.lane).toBe(board.workConversationId);
    expect(board.tasks.map(t => t.status)).toEqual(["done","done","done"]);
    // The turn's token total comes after the context snapshot and has no `used`: the board still shows the snapshot.
    expect(a).toMatchObject({ used: 321, backend: "fake", ai: { model: "m1" } });
    const tokens = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='usage' and json_type(data,'$.input')='integer'", a.runId);
    expect(tokens.map(t => JSON.parse(t.data))).toEqual([expect.objectContaining({ input: 70, output: 7, cached: 30 })]);
    const get = async (path: string) => (await fetch(app.baseUrl + path)).json();
    expect(await get("/api/agent-work/" + id + "/board")).toMatchObject({ status: "review", askRunId: id });
    expect(await get("/api/runs/" + id)).toMatchObject({ board: { workId: id } });
    expect(await get("/api/runs/" + a.runId)).toMatchObject({ board: { workId: id, taskId: tasks[0].id } });
    await createUser(app, { id: "reader", name: "用户" });
    const token = await createApiToken(app, "reader", "test");
    expect((await fetch(app.baseUrl + "/api/agent-work/" + id + "/board",{ headers: { authorization: "Bearer " + token } })).status).toBe(404);
  }, 60000);

  it("仅有子运行权限时，详情省略任务板入口，事件流过滤该板", async () => {
    const space = "material";
    await createSpace(app, { id: space, name: "核对材料" });
    await createUser(app, { id: "editor", name: "编辑" });
    await addMember(app, space, "editor", "editor");
    saveAgentSpec(app, { name: "narrow", space, description: "核对一份材料", prompt: "核对材料" }, "user");
    const { id, tasks } = await dispatch(["first", "second"], [{ agent: "narrow" }]);
    await wave(id, 1);
    const childId = tasks[0].attempts[0].runId;
    const headers = { authorization: "Bearer " + await createApiToken(app, "editor", "test") };
    const get = (path: string) => fetch(app.baseUrl + path, { headers });
    expect((await get("/api/agent-work/" + id + "/board")).status).toBe(404);
    const detail = await get("/api/runs/" + childId);
    expect(detail.status).toBe(200);
    const body = await detail.json();
    expect(body.run.id).toBe(childId);
    expect(body).not.toHaveProperty("board");

    const controller = new AbortController();
    try {
      const response = await fetch(app.baseUrl + "/api/events", { headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) });
      const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      await app.emit({ type: "work", workId: id });
      await app.emit({ type: "run", runId: childId, status: "done" });
      let received = "";
      while (!received.includes(childId)) {
        const chunk = await stream.read();
        if (chunk.done) break;
        received += chunk.value;
      }
      expect(received).toContain(childId);
      expect(received).not.toContain(`"workId":"${id}"`);
    } finally { controller.abort(); }
  }, 60000);

  it("长报告可从协调消息的续页起点读到中段依据和尾页", async () => {
    const { id, ctx } = await dispatch(["longreport", "ok"]);
    await wave(id, 1);
    const board = await readBoard(app, id);
    const message = (await threadMessages(app, board.workConversationId)).find(m => m.meta.board === id)!.text;
    expect(message).not.toContain("核验依据");
    const readNext = async (text: string) => {
      const [, run_id, offset] = /报告续页：read_run run_id=(\w+) offset=(\d+)/.exec(text)!;
      const result = await callTool(ctx, "read_run", { run_id, offset: Number(offset) });
      expect(result.isError, result.text).toBe(false);
      return result.text;
    };
    const middle = await readNext(message);
    expect(middle.startsWith("📄")).toBe(true);
    expect(middle).toContain("核验依据：材料第九行");
    expect(await readNext(middle)).toMatch(/^文+$/);
  }, 60000);

  it("共享会话的成员派出任务板后以自己的身份验收", async () => {
    const userId = "member";
    await createUser(app, { id: userId, name: "成员" });
    const spaceId = "personal-member";
    const thread = await createThread(app, { spaceId, channel: "web", userId: "owner" });
    const origin = await createRun(app, { kind: "ask", title: "成员发起", spaceId, userId, input: { conversationId: thread.id, userId } });
    const ctx: ToolContext = { app, runId: origin.id, spaceId, spaces: [spaceId], tools: null, actor: "agent", userId };
    const tasks = ["autoaccept", "ok"].map(title => ({ title, goal: "材料编号 " + title, accept: "给出材料" }));
    const result = await callTool(ctx, "dispatch_work", { title: "成员核对", tasks });
    expect(result.isError, result.text).toBe(false);
    const { workConversationId } = await readBoard(app, origin.id);
    expect((await getThread(app, workConversationId)).userId).toBe(userId);
    const waiting = await createRun(app, { kind: "ask", title: "其他成员留言", userId: "owner", spaceId, lane: workConversationId,
      input: { conversationId: workConversationId }, notBefore: new Date(Date.now() + 60000).toISOString() });
    await vi.waitFor(async () => expect(await coordinates(origin.id)).toHaveLength(1), { timeout: 15000 });
    expect((await getRun(app, waiting.id)).input.coordinate).toBeUndefined();
    await cancelRun(app, waiting.id);
    const coordinator = await wave(origin.id, 1);
    expect(coordinator.lane).toBe(workConversationId);
    expect(await runUser(app, coordinator.id)).toBe(userId);
    expect((await readBoard(app, origin.id)).tasks.map(t => [t.status, t.verdict?.by])).toEqual(tasks.map(() => ["accepted", coordinator.id]));
  }, 60000);

  it("失败不挡验收，换模型只重做原块，两次后只能接受或阻塞", async () => {
    const { id, ctx, tasks } = await dispatch(["ok","fail"]);
    await wave(id,1);
    const before = await readBoard(app,id);
    expect(before.tasks.map(t => t.status)).toEqual(["done","failed"]);
    const failed = before.tasks[1].attempts[0].runId;
    const retry = await fetch(app.baseUrl + "/api/runs/" + failed + "/retry", { method: "POST" });
    expect(retry.status).toBe(409);
    for (const target of [failed, id]) {
      const swap = await callTool(ctx, "switch_run_ai", { run_id: target, execution: { profile: "fake", model: "m2", reason: "核对材料" } });
      expect(swap.text).toContain("work_review");
    }
    const review = (decisions: unknown[]) => callTool(ctx,"work_review",{ work_id: id, decisions });
    const redo = { task: tasks[1].id, decision: "redo", note: "补齐材料", execution: "strong" };
    expect((await review([{ task: tasks[0].id, decision: "accept" },redo])).isError).toBe(false);
    await wave(id,2);
    const after = await readBoard(app,id);
    const message = (await threadMessages(app, after.workConversationId)).filter(m => m.meta.board === id).at(-1)!.text;
    expect(message).toContain("已有决定：接受");
    expect(message).not.toContain("本轮验收 ID：" + tasks[0].id);
    expect(message).toContain("本轮验收 ID：" + tasks[1].id);
    expect(after.tasks[0].attempts).toEqual(before.tasks[0].attempts);
    expect(after.tasks[1]).toMatchObject({ status: "done", report: "材料报告 fail" });
    const second = after.tasks[1].attempts[1];
    expect(second.model).toBe("m2");
    expect((await getRun(app,second.runId)).input.task).toContain(redo.note);
    expect((await review([redo])).isError).toBe(false);
    await wave(id,3);
    expect((await review([redo])).text).toContain("最多重做 2 次");
    expect((await review([{ task: tasks[1].id, decision: "block", note: "证据有冲突" }])).isError).toBe(false);
    expect((await readBoard(app,id)).status).toBe("summarized");
    expect((await readBoard(app,id)).tasks[1].verdict?.note).toBe("证据有冲突");
  }, 90000);

  it("可选块不挡协调，运行超时后标失败，迟到的收尾不再触发协调", async () => {
    const { id,tasks } = await dispatch(["autoaccept","slow"],[{}, { required: false }]);
    const turn = await wave(id,1);
    const board = await readBoard(app,id);
    expect(board.tasks[0]).toMatchObject({ status: "accepted", verdict: { by: turn.id } });
    expect(board.tasks[1].status).toBe("running");
    expect(board.status).toBe("summarized");
    await run(app.db,"update agent_work_tasks set deadline_at=? where id=?","2000-01-01",tasks[1].id);
    await maintainBoards(app);
    expect((await waitForRun(app,tasks[1].attempts[0].runId)).status).toBe("cancelled");
    expect((await readBoard(app,id)).tasks[1]).toMatchObject({ status:"failed", report:"超时" });
    expect(await coordinates(id)).toHaveLength(1);
  },60000);

  it("取消整板停止已启动和排队的尝试",async () => {
    const { id,ctx,tasks } = await dispatch(["slow","slow","slow"]);
    expect((await callTool(ctx,"work_cancel",{ work_id:id })).isError).toBe(false);
    await wave(id,1);
    for (const t of tasks) expect((await waitForRun(app,t.attempts[0].runId)).status).toBe("cancelled");
    expect((await readBoard(app,id)).tasks.every(t => t.status === "cancelled")).toBe(true);
  },60000);

  it("档案的子任务拿不到交办和发消息工具", async () => {
    saveAgentSpec(app,{ name:"material-check",description:"核对材料",prompt:"逐项核对",status:"active",tools:["group:delegate","group:lark-msg","group:ask"] },"user");
    const { id } = await dispatch(["permissions","ok"],[{ agent:"material-check" }]);
    await wave(id,1);
    expect((await readBoard(app,id)).tasks[0].report).toMatch(/工具核对：\s*材料报告 permissions/);
  },60000);

  it("旧执行者在取消后清理期间仍占板内名额，迟到结果保留在旧尝试", async () => {
    const original = __testHandlers.get("agent")!;
    const limit = app.config.agents.workBoard.concurrency;
    const cleanup = { resolve: () => {}, promise: Promise.resolve() };
    cleanup.promise = new Promise<void>((resolve) => { cleanup.resolve = resolve; });
    let starts = 0;
    app.config.agents.workBoard.concurrency = 1;
    __testHandlers.set("agent", async ctx => {
      if (starts++ !== 0) return original(ctx);
      await cleanup.promise;
      return { answer: "旧尝试的报告" };
    });
    try {
      const { id, ctx, tasks } = await dispatch(["first","second"]);
      await vi.waitFor(() => expect(starts).toBe(1));
      expect((await callTool(ctx, "work_cancel", { work_id: id })).isError).toBe(false);
      await wave(id, 1);
      expect((await callTool(ctx, "work_review", { work_id: id, decisions: [{ task: tasks[0].id, decision: "redo" }] })).isError).toBe(false);
      expect(starts).toBe(1);
      const retryId = (await readBoard(app,id)).tasks[0].attempts[1].runId;
      expect((await getRun(app,retryId)).status).toBe("queued");
      cleanup.resolve();
      await wave(id, 2);
      expect((await readBoard(app,id)).tasks[0]).toMatchObject({
        status: "done", report: "材料报告 first", attempts: [{ result: "已取消" }, { result: "材料报告 first" }],
      });
    } finally {
      cleanup.resolve();
      __testHandlers.set("agent", original);
      app.config.agents.workBoard.concurrency = limit;
    }
  },60000);

  it("重启收回失去运行的块，保留排队的块，收齐只协调一次", async () => {
    // A board's blocks are background work (nobody waits on them as on an answer, runs.ts).
    const limit = app.config.concurrency;
    app.config.concurrency = 0;
    let id: string;
    try {
      const board = await dispatch(["lost","ok"]);
      id = board.id;
      const t = board.tasks[0];
      await run(app.db,"delete from runs where id=?", t.attempts[0].runId);
      await run(app.db,"update agent_work_tasks set status='running' where id=?",t.id);
      await maintainBoards(app,true);
      expect((await readBoard(app,id)).tasks[0]).toMatchObject({ status:"failed", report:"服务重启" });
      expect(await coordinates(id)).toHaveLength(0);
    } finally { app.config.concurrency = limit; }
    await wave(id,1);
    await maintainBoards(app,true);
    expect(await coordinates(id)).toHaveLength(1);
  },60000);
});

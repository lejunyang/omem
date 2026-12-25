import { describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { __testHandlers as handlers, createRun, getRun, startWorker } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { autoTurnsSinceOwner, maxAutoTurns, workContext, workDeliveryTarget, workInConversation, type AgentWork } from "../../../src/context/work/agent-work.ts";
import { deliverCoordination } from "../../../src/kernel/agent/jobs.ts";
import { ANSWER_BEFORE_BUTTONS, cutSegment, KEEPS_REPLY_TOGETHER, replyFromSegments } from "../../../src/kernel/agent/types.ts";
import { localPathLinks } from "../../../src/kernel/channels/common.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { all, run } from "../../../src/core/db.ts";
import type { RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

/**
 * Stubs for the run kinds the work loop uses. The specialist answers with a report; the main
 * assistant's coordination turn (an ask with `coordinate`) is played by `coordinator`, which gets a
 * tool context of its own run (the real turn's tools see the same) and returns its reply.
 */
function stubHandlers(app: Awaited<ReturnType<typeof testApp>>, coordinator: (ctx: ToolContext, run: RunContext["run"]) => Promise<string>) {
  const origAgent = handlers.get("agent");
  const origAsk = handlers.get("ask");
  handlers.set("agent", async (ctx: RunContext) => ({ answer: `报告：${(ctx.run.input as { task: string }).task.slice(0, 20)}，${"结论A".repeat(200)}` }));
  handlers.set("ask", async (ctx: RunContext) => {
    const input = ctx.run.input as { conversationId: string; coordinate?: { workId: string; sourceRunIds?: string[] } };
    if (!input.coordinate) return { answer: "" };
    const tctx: ToolContext = { app, runId: ctx.run.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    const answer = await coordinator(tctx, ctx.run);
    await deliverCoordination(ctx, input.coordinate, answer);
    return { answer };
  });
  return () => {
    if (origAgent) handlers.set("agent", origAgent);
    if (origAsk) handlers.set("ask", origAsk);
  };
}

async function settle(app: Awaited<ReturnType<typeof testApp>>, workId: string, ms = 15000) {
  const fresh = async () => ((await getRun(app, workId)).output as { agentWork: AgentWork }).agentWork;
  const busy = async () => (await all(app.db, "select id from runs where (parent_id = ? or lane = ?) and status in ('queued','running')", workId, (await fresh()).workConversationId)).length > 0;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 150));
    if (!await busy()) {
      await new Promise((r) => setTimeout(r, 300));
      if (!await busy()) break;
    }
  }
  return fresh();
}

describe("multi-agent work", async () => {
  // The run worker is process-wide, starts once and keeps polling: the cases share one app,
  // whose temporary database stays open until the test process ends.
  const app = await testApp();
  await startWorker(app);

  it("hands each report to the main assistant in the work conversation; its reply goes out once, with the report folded", async () => {
    const restore = stubHandlers(app, async () => "这一轮查清了 X：结论 A。不需要你决定。");
    try {
      saveAgentSpec(app, { name: "researcher-x", description: "调研", prompt: "只做调研", status: "active" }, "user");
      const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "长任务", input: { conversationId: root.id } });
      const ctx: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
      const out = await callTool(ctx, "run_agent", { name: "researcher-x", own_topic: true, task: "去调研 X 的现状，给出建议" });
      expect(out.isError).toBe(false);
      expect(out.text).toMatch(/你会在那个工作会话里接手/);

      const w = await settle(app, ask.id);
      expect(w.rounds.map((r) => r.agent)).toEqual(["researcher-x"]);
      // The report sits in the work conversation as the agent's, and a coordination turn read it.
      const workMsgs = await threadMessages(app, w.workConversationId, { limit: 50 });
      const report = workMsgs.find((m) => (m.meta.agentReport as { runId?: string } | undefined)?.runId === w.rounds[0].runId);
      expect(report?.text).toContain("结论A结论A");
      const coord = await all<{ input: string }>(app.db, "select input from runs where lane = ? and kind = 'ask'", w.workConversationId);
      expect(coord.map((c) => JSON.parse(c.input).coordinate.sourceRunIds)).toEqual([[w.rounds[0].runId]]);
      // With no topic (web) the reply goes to the conversation the work was asked from, once, report folded.
      const replies = (await threadMessages(app, root.id, { limit: 50 })).filter((m) => m.text.includes("这一轮查清了 X"));
      expect(replies.length).toBe(1);
      expect(String(replies[0].meta.details)).toContain("结论A结论A");
      expect((await threadMessages(app, root.id, { limit: 50 })).some((m) => m.text.includes("结论A".repeat(50)))).toBe(false);
    } finally {
      restore();
    }
  }, 60000);

  it("keeps the loop going on its own and stops at the cap until the owner speaks", async () => {
    // The cap is a setting (agents.autoAdvance.turns).
    app.config.agents.autoAdvance = { ...app.config.agents.autoAdvance, turns: 3 };
    const results: string[] = [];
    const restore = stubHandlers(app, async (tctx) => {
      const r = await callTool(tctx, "run_agent", { own_topic: true, task: "继续往下查" });
      results.push(r.isError ? `ERR ${r.text}` : "ok");
      return r.isError ? "已自动推进到上限，汇报进展：……要继续吗？" : "让 researcher-z 继续查下一步。";
    });
    try {
      saveAgentSpec(app, { name: "researcher-z", description: "调研", prompt: "只做调研", status: "active" }, "user");
      const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "长任务", input: { conversationId: root.id } });
      const ctx: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
      await callTool(ctx, "run_agent", { name: "researcher-z", own_topic: true, task: "第一轮" });
      const w = await settle(app, ask.id, 40000);
      const MAX_AUTO_TURNS = maxAutoTurns(app);
      expect(results.slice(0, MAX_AUTO_TURNS)).toEqual(Array(MAX_AUTO_TURNS).fill("ok"));
      expect(results[MAX_AUTO_TURNS]).toMatch(/^ERR .*已经自动推进了/);
      expect(w.rounds.length).toBe(MAX_AUTO_TURNS + 1);
      // The owner speaking in the work resets the count.
      expect(await autoTurnsSinceOwner(app, w)).toBe(MAX_AUTO_TURNS + 1);
      await addMessage(app, w.workConversationId, "user", "继续，范围扩大到全部", null, {});
      expect(await autoTurnsSinceOwner(app, w)).toBe(0);
      // A later round is told what happened in the work so far.
      const context = await workContext(app, w, "none");
      expect(context).toContain("继续，范围扩大到全部");
      expect(context).toContain("researcher-z（第 1 轮报告）");
    } finally {
      restore();
    }
  }, 90000);

  it("in a topic: the reply goes to the topic only, and run_agent inside it continues the same work", async () => {
    const restore = stubHandlers(app, async () => "话题里的协调回复");
    try {
      saveAgentSpec(app, { name: "researcher-y", description: "调研", prompt: "只做调研", status: "active" }, "user");
      const root = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_chat", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "长任务", input: { conversationId: root.id } });
      const ctx: ToolContext = { app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
      expect((await callTool(ctx, "run_agent", { name: "researcher-y", own_topic: true, task: "第一轮" })).isError).toBe(false);
      const first = ((await getRun(app, ask.id)).output as { agentWork: AgentWork }).agentWork;
      // The topic was opened in Feishu: the work conversation now has the topic key, as Feishu names it.
      await run(app.db, "update conversations set external_id = ? where id = ?", "oc_chat#omt_abc", first.workConversationId);
      expect((await workInConversation(app, first.workConversationId))?.askRunId).toBe(ask.id);
      expect(await workDeliveryTarget(app, first)).toBe(first.workConversationId);
      const w1 = await settle(app, ask.id);
      expect((await threadMessages(app, w1.workConversationId, { limit: 50 })).filter((m) => m.text === "话题里的协调回复").length).toBe(1);
      expect((await threadMessages(app, root.id, { limit: 50 })).some((m) => m.text.includes("话题里的协调回复"))).toBe(false);

      // The owner replies in the topic; the main assistant there delegates again → same work, same topic.
      const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "话题里追问", input: { conversationId: w1.workConversationId } });
      const again = await callTool({ ...ctx, runId: turn.id }, "run_agent", { name: "researcher-y", own_topic: true, task: "第二轮：补充数据" });
      expect(again.isError).toBe(false);
      expect(again.text).toMatch(/话题里安排/);
      const w2 = await settle(app, ask.id);
      expect(w2.workConversationId).toBe(w1.workConversationId);
      expect(w2.rounds.filter((r) => r.agent === "researcher-y").length).toBe(2);
      expect(((await getRun(app, turn.id)).output as { agentWork?: AgentWork }).agentWork).toBeUndefined();
    } finally {
      restore();
    }
  }, 60000);

  it("continues an old work from a new topic there: rounds fork into the new conversation, queued old-lane rounds are cancelled", async () => {
    // The owner first starts a work in the old topic and lets its auto loop settle.
    let ask0: string;
    let stale: AgentWork;
    const quiet0 = stubHandlers(app, async () => "旧话题协调回复");
    try {
      saveAgentSpec(app, { name: "researcher-fork", description: "调研", prompt: "只做调研", status: "active" }, "user");
      const oldRoot = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_c#omt_old2", userId: "owner" });
      const a0 = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "旧任务", input: { conversationId: oldRoot.id } });
      ask0 = a0.id;
      await callTool({ app, runId: a0.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" }, "run_agent", { name: "researcher-fork", own_topic: true, task: "第一轮" });
      stale = await settle(app, a0.id, 40000);
    } finally {
      quiet0();
    }
    // Now the owner opens a new topic; its assistant turn continues the old work by ask id.
    const quiet1 = stubHandlers(app, async () => "不应由协调回合触发");
    try {
      const newRoot = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_c#omt_new2", userId: "owner" });
      const ask1 = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "新话题", input: { conversationId: newRoot.id } });
      const out = await callTool({ app, runId: ask1.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" }, "run_agent", { work_id: ask0, task: "新话题里的新要求" });
      expect(String(out.text)).toContain("转到当前话题");
      const w = ((await getRun(app, ask0)).output as { agentWork: AgentWork }).agentWork;
      expect(w.workConversationId).not.toBe(stale.workConversationId);
      expect(w.rootConversationId).toBe(newRoot.id);
      await settle(app, ask0, 30000);
      const newMsgs = await threadMessages(app, w.workConversationId, { limit: 50 });
      expect(newMsgs.some((m) => m.text.includes("结论A"))).toBe(true);
      const oldAfter = (await threadMessages(app, stale.workConversationId, { limit: 50 })).filter((m) => m.createdAt > ask1.createdAt);
      expect(oldAfter.some((m) => m.text === "已转到新话题")).toBe(false);
    } finally {
      quiet1();
    }
  }, 90000);

  it("with milestones (default) only the turn that stopped is posted; turns that handed on stay in the work conversation", async () => {
    app.config.agents.autoAdvance = { ...app.config.agents.autoAdvance, turns: 2 };
    const restore = stubHandlers(app, async (tctx) => {
      const r = await callTool(tctx, "run_agent", { own_topic: true, task: "继续" });
      return r.isError ? "到上限了：进展是……要继续吗？" : "让它接着查。";
    });
    try {
      saveAgentSpec(app, { name: "loop-m", description: "调研", prompt: "只做调研", status: "active" }, "user");
      const root = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "长任务", input: { conversationId: root.id } });
      await callTool({ app, runId: ask.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" }, "run_agent", { name: "loop-m", own_topic: true, task: "第一轮" });
      const w = await settle(app, ask.id, 40000);
      expect(w.rounds.length).toBe(3);
      const posted = (await threadMessages(app, root.id, { limit: 50 })).filter((m) => m.role === "assistant");
      expect(posted.map((m) => m.text)).toEqual(["到上限了：进展是……要继续吗？"]);
      const kept = (await threadMessages(app, w.workConversationId, { limit: 50 })).filter((m) => m.meta.progressOnly);
      expect(kept.map((m) => m.text)).toEqual(["让它接着查。", "让它接着查。"]);
    } finally {
      restore();
    }
  }, 60000);
});

describe("replies", () => {
  it("keeps the text after the last tool call as the reply", () => {
    expect(replyFromSegments(["只有一段"])).toBeUndefined();
    const answer = `结论：${"这里是完整的回答，包含需要的数据和依据。".repeat(5)}`;
    expect(replyFromSegments(["我先核对一下。", "查到 3 条。", answer])).toBe(answer);
    // A short closing line after a final tool call (a write) keeps the answer before it.
    expect(replyFromSegments(["我先查。", "答案是 42，依据是材料第 3 行。", "已记下。"])).toBe("答案是 42，依据是材料第 3 行。\n\n已记下。");
  });

  it("keeps the answer together across attaching buttons and loading tools", () => {
    const answer = `结论：${"查询接口不返回审核 ID，要用工具 ID 和 Source 调审核代理查。".repeat(3)}`;
    const closing = "This turn only answers the question; I didn't write anything to memory or the knowledge base.";
    const segments = [""];
    const say = (t: string) => { segments[segments.length - 1] += t; };
    say("正在读代码。");
    cutSegment(segments, "Terminal");
    say(answer);
    for (const title of ["ToolSearch", "omem: suggest_next"]) cutSegment(segments, title);
    say(closing);
    expect(replyFromSegments(segments)).toBe(`${answer}\n\n${closing}`);
    for (const title of ["mcp.omem.suggest_next", "Tool: omem/suggest_next", "Run mcp_omem_suggest_next", "mcp__omem__suggest_next"]) expect(KEEPS_REPLY_TOGETHER.test(title)).toBe(true);
    // A real step after the narration still starts the reply afresh.
    const work = [""];
    work[0] += "我先查一下。";
    cutSegment(work, "omem: search");
    work[work.length - 1] += answer;
    expect(replyFromSegments(work)).toBe(answer);
    expect(KEEPS_REPLY_TOGETHER.test("omem tool search query=suggest_next_steps")).toBe(false);
  });

  it("leaves out what comes after attaching buttons to an answer already written", () => {
    const answer = `他的账号没有缺权限，是把“没登录”报成了“没权限”。\n\n${"实际报错是缺少浏览器会话，换账号重跑也超时了。".repeat(14)}`;
    expect(answer.length).toBeGreaterThanOrEqual(ANSWER_BEFORE_BUTTONS);
    const turn = (steps: Array<string | { tool: string }>) => {
      const segments = [""];
      for (const s of steps) typeof s === "string" ? (segments[segments.length - 1] += s) : cutSegment(segments, s.tool);
      return replyFromSegments(segments) ?? segments.join("");
    };
    // A closing line, even after a failed first call, and a copy of the whole answer are both left out.
    expect(turn(["我先查。", { tool: "omem: search" }, answer, { tool: "omem: suggest_next" }, { tool: "omem: suggest_next" }, "The answer above is my full reply. Below it are two buttons."])).toBe(answer);
    expect(turn([answer, { tool: "mcp__omem__suggest_next" }, "参数写错了，重新附。", { tool: "mcp__omem__suggest_next" }, answer])).toBe(answer);
    // A lead-in before the call is not an answer: the answer written after it is kept, together with it.
    const lead = "核对做完了，正在附上下一步按钮，然后给结论。";
    expect(turn([{ tool: "Terminal" }, lead, { tool: "omem: suggest_next" }, answer])).toBe(`${lead}\n\n${answer}`);
    // Real work after the buttons starts the reply afresh.
    expect(turn([answer, { tool: "omem: suggest_next" }, "再查一下。", { tool: "omem: search" }, "补充：查到第 4 条。".repeat(10)])).toBe("补充：查到第 4 条。".repeat(10));
    // Nothing after the call: the answer stands.
    expect(turn([answer, { tool: "omem: suggest_next" }])).toBe(answer);
  });

  it("turns links to files on this machine into readable references", async () => {
    const app = await testApp();
    try {
      const root = mkdtempSync(join(tmpdir(), "omem-repo-"));
      await run(app.db, "insert into spaces(id,name,kind,description,root_path,settings,created_at,updated_at) values('project-a','项目 A','repo','',?,'{}',?,?)", root, new Date().toISOString(), new Date().toISOString());
      const md = `[模板合并代码](${root}/src/download/index.ts#L120-L140) 和 [导出](/tmp/out/result.xlsx)，另见 [文档](https://example.com/a)`;
      const out = await localPathLinks(app, md);
      expect(out).toContain("模板合并代码（项目 A · `src/download/index.ts:120-140`）");
      expect(out).toContain("导出（`result.xlsx`）");
      expect(out).toContain("[文档](https://example.com/a)");
      expect(out).not.toContain(`](${root}`);
      expect(out).not.toContain("](/tmp");
    } finally {
      app.db.close();
    }
  });
});

describe("agent learning separation", () => {
  it("keeps agent specs short: long procedural prompts are redirected to skills/memories", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "reviewer-z", description: "评审", prompt: "短身份：只做评审。", status: "active" }, "user");
    const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", spec: "reviewer-z" };
    const r = await callTool(ctx, "save_agent", { name: "reviewer-z", prompt: "x".repeat(4001) });
    expect(r.isError).toBe(true);
    expect(String(r.text)).toMatch(/save_skill/);
    // The owner editing in the web UI is not limited.
    expect(() => saveAgentSpec(app, { name: "reviewer-z", prompt: "y".repeat(4001) }, "user")).not.toThrow();
    app.db.close();
  });
});

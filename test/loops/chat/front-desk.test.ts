import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { frontFixture } from "./front-fixture.ts";
import { passToTurn, workSnapshot } from "../../../src/loops/chat/front-desk.ts";
import { receive, registerThreadSender } from "../../../src/kernel/agent/session/inbox.ts";
import { ask } from "../../../src/kernel/agent/jobs.ts";
import { mayStayQuiet } from "../../../src/loops/chat/quiet.ts";
import { addRunEvent, cancelRun, createRun, runUser, getRun, listRuns, runEvents, setRunOutput, trackAbort, updateQueuedRun, waitForAnswerRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { takeSteering } from "../../../src/loops/chat/steer.ts";
import { sinceLastTurn } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, conversationMessages, createThread, getThread, setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { answerFromChannel } from "../../../src/kernel/channels/common.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { setCotSdk } from "../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { setLarkBotClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { run } from "../../../src/core/db.ts";
import { addMember, createApiToken, createUser, updateUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { testLarkConfig } from "../../helpers.ts";

const future = new Date(Date.now() + 3600_000).toISOString();
const FRONT_ANSWER = "已经核对退款记录，正在复查差异。";

describe("front desk during a live ask", async () => {
  const { app, server, lastCall, steerLog, release, ready, age, channel, held, prompts, frontWaiting } = await frontFixture();

  it("steers a short turn exactly as before", async () => {
    const work = await held("short", false);
    try {
      const extra = await receive(app, { userId: "owner", ...channel("short"), text: "只查退款" });
      expect((await getRun(app, extra.runId!)).kind).toBe("ask");
      expect((await waitForRun(app, extra.runId!)).output.steeredInto).toBe(work.id);
      expect(await listRuns(app, { kind: "front" })).toHaveLength(0);
    } finally { work.unlock(); await waitForRun(app, work.id); }
  });

  it("answers in a separate lane, and the next main prompt gets that Q&A once", async () => {
    const work = await held("context");
    try {
      const front = await ask(app, { userId: "owner", conversationId: work.thread, text: "退款进展怎样？" });
      const done = await waitForRun(app, front.runId!);
      expect(done).toMatchObject({ kind: "front", lane: `front:${work.thread}`, status: "done", output: { answer: FRONT_ANSWER } });
      expect(await getRun(app, work.id)).toMatchObject({ status: "running", output: {} });
      expect(await conversationMessages(app, work.thread)).toContainEqual(expect.objectContaining({ runId: done.id, text: FRONT_ANSWER,
        meta: { front: true, replyTo: [front.messageId], workingRunId: work.id } }));
      expect((await server.inject(`/api/conversations/${work.thread}`)).json()).toMatchObject({ working: { runId: work.id }, front: [] });
      const system = (await runEvents(app, done.id)).find(e => e.type === "prompt")?.data as { instructions: number };
      expect(system.instructions).toBeGreaterThan(900);
      expect(system.instructions).toBeLessThan(1550);
    } finally { work.unlock(); }
    const original = await waitForRun(app, work.id);
    expect(JSON.parse(String(original.output.answer))).toMatchObject({ turn: 1 });
    expect(original.output.steered).toBeUndefined();
    for (const next of ["把账单编号也列一下", "按金额排序"]) {
      const follow = await ask(app, { userId: "owner", conversationId: work.thread, text: next });
      expect((await waitForRun(app, follow.runId!)).status).toBe("done");
      const prompt = prompts().findLast(p => p.includes(`msg:${follow.messageId}`))!;
      const counts = (text: string) => prompt.split(text).length - 1;
      const want = next.startsWith("把") ? 1 : 0;
      expect(counts("退款进展怎样？")).toBe(want);
      expect(counts(FRONT_ANSWER)).toBe(want);
      expect(counts("前台回应（")).toBe(want);
    }
  });

  it("reads bounded live details, boards and recursive descendants without tool output", async () => {
    const work = await held("tree");
    const child = await createRun(app, { userId: await runUser(app, work.id), kind: "agent", title: "核对退款账单", spaceId: "personal", parentId: work.id, notBefore: future });
    const grandchild = await createRun(app, { userId: await runUser(app, child.id), kind: "agent", title: "核对交易时间", spaceId: "personal", parentId: child.id, notBefore: future });
    const earlier = await createRun(app, { userId: "owner", kind: "ask", title: "较早的发布检查", spaceId: "personal", lane: work.thread, notBefore: future });
    const oldChild = await createRun(app, { userId: await runUser(app, earlier.id), kind: "agent", title: "部署待查", spaceId: "personal", parentId: earlier.id, notBefore: future });
    await run(app.db, "update runs set status='done' where id=?", earlier.id);
    try {
      const mark = new Date().toISOString();
      await setRunOutput(app, work.id, { agentWork: { askRunId: work.id, rootConversationId: work.thread, workConversationId: work.thread,
        larkKey: null, larkMessageId: null, title: "并行核对退款", rounds: [], awaitingUser: false, runs: 1 } });
      await run(app.db, `insert into agent_work_tasks(id,work_id,seq,title,goal,accept,scope,status,attempts,run_id,deadline_minutes,deadline_at,created_at,updated_at)
        values (?,?,1,'板上核对账目','核对清单','明确差异','null','running',?,?,30,?,?,?)`, "board-task", work.id, JSON.stringify([{ runId: child.id, status: "queued", queuedAt: mark }]), child.id, future, mark, mark);
      await addRunEvent(app, work.id, "plan", { entries: [{ content: "核对退款记录", status: "completed" }, { content: "复查差异", status: "in_progress" }] });
      await addRunEvent(app, work.id, "tool", { id: "step-1", title: "mcp__omem__search", status: "in_progress" });
      await addRunEvent(app, work.id, "tool-call", { name: "search", phase: "start" });
      await addRunEvent(app, work.id, "tool-call", { name: "search", phase: "end", ok: true });
      await addRunEvent(app, work.id, "tool", { id: "step-1", title: "mcp__omem__search", status: "completed", output: "勿带入的工具输出" });
      await addRunEvent(app, work.id, "tool", { id: "step-2", title: "对照两张表", status: "in_progress" });
      await addRunEvent(app, work.id, "text", { text: "差异集中在同一天" });
      await addMessage(app, work.thread, "assistant", "已经找到待核对的三笔", null, { interim: true, runId: work.id, replyTo: [work.messageId] });
      const extra = await addMessage(app, work.thread, "user", "只看周二", work.id);
      await setRunOutput(app, work.id, { steered: [extra] });
      const snapshot = await workSnapshot(app, work.thread, await getRun(app, work.id), { user: "owner" });
      for (const text of [work.id, "查清项目 A 的退款差异", "只看周二", "[已完成] 核对退款记录", "对照两张表：进行中", "差异集中在同一天",
        "已经找到待核对的三笔", "板上核对账目", child.id, grandchild.id, "第 2 层", oldChild.id]) expect(snapshot).toContain(text);
      expect(snapshot).not.toContain("勿带入的工具输出");
      expect(snapshot.match(/search：完成/g)).toHaveLength(1);
      expect(snapshot.length).toBeLessThanOrEqual(6000);
      const front = await receive(app, { userId: "owner", ...channel("tree"), text: "查细一点 @front-read" });
      const result = await waitForRun(app, front.runId!);
      expect(String(result.output.answer)).toContain("已经找到待核对的三笔");
      expect(String(result.output.answer)).toContain(grandchild.id);
      expect(String(result.output.answer)).not.toContain("勿带入的工具输出");
      const board = await receive(app, { userId: "owner", ...channel("tree"), text: "看任务树 @front-work" });
      expect(String((await waitForRun(app, board.runId!)).output.answer)).toContain(grandchild.id);
      const called = lastCall();
      expect(called.tools.filter((t: string) => !t.startsWith("omem_"))).toEqual(expect.arrayContaining(["pass_to_turn", "stop_turn", "work_status"]));
      for (const forbidden of ["run_agent", "list_skills", "wait_answer", "lark_send"]) expect(called.tools).not.toContain(forbidden);
      const api = (await server.inject(`/api/conversations/${work.thread}`)).json();
      expect(api.messages).toContainEqual(expect.objectContaining({ runId: null, meta: expect.objectContaining({ interim: true, runId: work.id }) }));
    } finally {
      for (const r of [child, grandchild, oldChild]) await cancelRun(app, r.id);
      work.unlock(); await waitForRun(app, work.id);
    }
  });

  it("passes a supplement once and leaves the original final answer intact", async () => {
    const work = await held("pass");
    try {
      const front = await receive(app, { userId: "owner", ...channel("pass"), text: "加上退款渠道 @front-pass" });
      const done = await waitForRun(app, front.runId!);
      const target = await getRun(app, String(done.output.passedTo));
      expect(target).toMatchObject({ kind: "ask", lane: work.thread, status: "cancelled",
        input: { passedOn: { frontRunId: done.id }, messageIds: [front.messageId] }, output: { steeredInto: work.id } });
      expect(done.output.answer).toContain("已接到");
      expect((await getRun(app, work.id)).output.steered).toEqual([front.messageId]);
    } finally { work.unlock(); }
    expect(JSON.parse(String((await waitForRun(app, work.id)).output.answer)).steered).toEqual(["加上退款渠道 @front-pass"]);
  });

  it("lets the original turn collect a waiting transfer at its next omem tool", async () => {
    const work = await held("next-tool");
    try {
      const front = await receive(app, { userId: "owner", ...channel("next-tool"), text: "只核对项目 A 的退款 @front-pass" });
      const done = await waitForRun(app, front.runId!);
      const next = String(done.output.passedTo);
      expect((await getRun(app, next)).status).toBe("queued");
      expect(done.output.answer).toContain("等它接走");
      work.unlock();
      const finished = await waitForRun(app, work.id);
      expect(finished.output.steered).toEqual([front.messageId]);
      expect(JSON.parse(String(finished.output.answer)).steered).toEqual(["只核对项目 A 的退款 @front-pass"]);
      expect(await getRun(app, next)).toMatchObject({ status: "cancelled", output: { steeredInto: work.id } });
    } finally { work.unlock(); }
  });

  it.each([
    ["next-pass", "@front-pass", false], ["next-empty", "@front-empty", false], ["next-fail", "@front-fail @ask-fail", true],
  ] as const)("posts a transfer that becomes a new ask (%s)", async (key, script, failed) => {
    const work = await held(key);
    const sent: { text: string; meta: Record<string, unknown> }[] = [];
    const undo = registerThreadSender("front-test", async (_t, text, meta) => { sent.push({ text, meta }); });
    try {
      const front = await receive(app, { userId: "owner", ...channel(key), text: `再查明细 ${script}`, externalMessageId: "external-supplement" });
      const done = await waitForRun(app, front.runId!);
      const next = await getRun(app, String(done.output.passedTo));
      expect(String(done.output.answer)).toContain("等它接走");
      expect(next).toMatchObject({ kind: "ask", status: "queued", lane: work.thread });
      expect(await mayStayQuiet(app, next)).toBe(false);
      work.unlock();
      expect((await waitForRun(app, work.id)).status).toBe("done");
      const outcome = await waitForRun(app, next.id);
      expect(outcome).toMatchObject({ status: failed ? "failed" : "done", output: { channelDelivered: true } });
      expect(sent).toHaveLength(1);
      expect(sent[0].meta).toMatchObject({ runId: next.id, replyTo: [front.messageId], larkReplyTo: "external-supplement" });
      expect(sent[0].text).toContain(failed ? "这一轮没做完就停了" : `再查明细 ${script}`);
    } finally { work.unlock(); undo(); }
  });

  it("stops the targeted run without changing its child or the queued next ask", async () => {
    const work = await held("stop");
    const child = await createRun(app, { userId: await runUser(app, work.id), kind: "agent", title: "独立核对", parentId: work.id, notBefore: future });
    const next = await createRun(app, { userId: "owner", kind: "ask", title: "后续任务", lane: work.thread, notBefore: future });
    try {
      const front = await receive(app, { userId: "owner", ...channel("stop"), text: "停止正在处理的这一轮 @front-stop" });
      const done = await waitForRun(app, front.runId!);
      expect(done.output.answer).toContain("已要求停止");
      work.unlock();
      expect((await waitForRun(app, work.id)).status).toBe("cancelled");
      for (const r of [child, next]) expect((await getRun(app, r.id)).status).toBe("queued");
      const denied = await callTool({ userId: "owner", app, runId: done.id, spaceId: "personal", spaces: null, tools: new Set(["pass_to_turn"]), actor: "agent" }, "pass_to_turn", {});
      expect(denied.isError).toBe(true);
    } finally { work.unlock(); await cancelRun(app, child.id); await cancelRun(app, next.id); }
  });

  it("merges a queued front burst and follows handedTo when the work finishes first", async () => {
    const work = await held("race");
    let id = "";
    const first = answerFromChannel(app, { userId: "owner", ...channel("race"), mergeMs: 60_000, text: "第一条补充" }, { onStart: runId => { id ||= runId; } });
    try {
      await vi.waitFor(() => expect(id).not.toBe(""));
      const second = await receive(app, { userId: "owner", ...channel("race"), mergeMs: 60_000, text: "第二条补充" });
      expect(second).toMatchObject({ runId: id, merged: false });
      expect((await server.inject(`/api/conversations/${work.thread}`)).json().front).toEqual([{ runId: id, startedAt: null, status: "queued" }]);
      work.unlock(); await waitForRun(app, work.id);
      await updateQueuedRun(app, id, { notBefore: new Date().toISOString() });
      const answers = await Promise.all([first, waitForAnswerRun(app, id)]);
      const front = await getRun(app, id);
      expect(front.output.handedTo).toBe(answers[1].id);
      expect(answers[1]).toMatchObject({ kind: "ask", lane: work.thread, status: "done" });
      expect(JSON.parse(answers[0]!)).toMatchObject({ msgs: ["第一条补充", "第二条补充"] });
      expect((await runEvents(app, id)).some(e => e.type === "prompt")).toBe(false);
    } finally { work.unlock(); if (id && (await getRun(app, id)).status === "queued") await cancelRun(app, id); }
  });

  it("does not route excluded senders, watched chats, and card answers to the front", async () => {
    await createSpace(app, { id: "front-project", name: "项目 A" });
    const member = await createUser(app, { id: "front-member", name: "小王" });
    await addMember(app, "front-project", member.id, "editor");
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "front-project" });
    const listen = await createThread(app, { userId: "owner", channel: "listen", spaceId: "front-project" });
    const markRunning = async (conversationId: string, meta: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => {
      const messageId = await addMessage(app, conversationId, "user", "查受限材料", null, meta);
      const r = await createRun(app, { userId: "owner", kind: "ask", title: "进行中的原请求", lane: conversationId, input: { conversationId, messageIds: [messageId], ...input }, notBefore: future });
      await run(app.db, "update runs set status='running' where id=?", r.id); await age(r.id);
      return r.id;
    };
    const running = [await markRunning(thread.id), await markRunning(listen.id)];
    const runs: string[] = [];
    try {
      for (const extra of [{ asker: "小林" }, { fromAsk: true }, { meta: { submission: true } }, { speaker: "小林" }]) {
        const r = await receive(app, { userId: "owner", conversationId: thread.id, text: "新增补充", mergeMs: 60_000, ...extra });
        runs.push(r.runId!);
        expect((await getRun(app, r.runId!)).kind).toBe("ask");
      }
      const watched = await receive(app, { userId: "owner", conversationId: listen.id, text: "关注范围", mergeMs: 60_000 });
      runs.push(watched.runId!);
      expect((await getRun(app, watched.runId!)).kind).toBe("ask");
    } finally {
      for (const id of runs) await cancelRun(app, id);
      for (const id of running) await run(app.db, "update runs set status='done' where id=?", id);
    }
  });

  it("takes a message at once while a turn nobody waits on works, and keeps an AI the message names", async () => {
    const markRunning = async (conversationId: string, input: Record<string, unknown>) => {
      const r = await createRun(app, { userId: "owner", kind: "ask", title: "进行中的一轮", lane: conversationId, input: { conversationId, messageIds: [], ...input }, notBefore: future });
      // Just started: an answer turn would still take steering for a while.
      await run(app.db, "update runs set status='running', started_at=? where id=?", new Date().toISOString(), r.id);
      return r.id;
    };
    const quiet = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const busy = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const wake = await markRunning(quiet.id, { wake: true });
    const answer = await markRunning(busy.id, { answer: true });
    const runs: string[] = [];
    try {
      const plain = await receive(app, { userId: "owner", conversationId: quiet.id, text: "进展怎样？", mergeMs: 60_000 });
      runs.push(plain.runId!);
      expect(await getRun(app, plain.runId!)).toMatchObject({ kind: "front", input: { workingRunIds: [wake] } });
      const named = await receive(app, { userId: "owner", conversationId: quiet.id, text: "/fake 换它查一下退款", mergeMs: 60_000 });
      runs.push(named.runId!);
      expect(named.runId).not.toBe(plain.runId);
      expect(await getRun(app, named.runId!)).toMatchObject({ kind: "front", input: { workingRunIds: [wake], turnAi: { profile: "fake" } } });
      // Someone waits on the turn under way: a message naming an AI queues its own turn as before.
      const own = await receive(app, { userId: "owner", conversationId: busy.id, text: "/fake 换它查一下退款", mergeMs: 60_000 });
      runs.push(own.runId!);
      expect(await getRun(app, own.runId!)).toMatchObject({ kind: "ask", lane: busy.id, input: { answer: true, turnAi: { profile: "fake" } } });
    } finally {
      for (const id of runs) await cancelRun(app, id);
      for (const id of [wake, answer]) await run(app.db, "update runs set status='done' where id=?", id);
    }
  });

  const frontReplies = async (thread: string) => (await conversationMessages(app, thread)).map(m => ({ text: m.text, ...(m.meta as { front?: boolean; replyTo?: string[] }) }))
    .filter(m => m.front).map(m => ({ text: m.text, replyTo: m.replyTo ?? [] }));
  // The turn under way was started by someone else: only then can a new message be split off as another matter.
  let others = 0;
  const startedByOther = async (runId: string) => {
    const other = await createUser(app, { id: `starter-${++others}`, name: "小林" });
    await run(app.db, "update runs set input=json_set(input,'$.userId',?) where id=?", other.id, runId);
  };
  async function shared(key: string) {
    const space = await createSpace(app, { id: `front-${key}`, name: "项目 A" });
    const member = await createUser(app, { id: `member-${key}`, name: "小王" });
    await addMember(app, space.id, member.id, "editor");
    const first = (text: string) => receive(app, { userId: "owner", ...channel(key), spaceId: space.id, text });
    const byMember = (text: string) => receive(app, { ...channel(key), spaceId: space.id, text, userId: member.id });
    return { space, member, first, byMember };
  }

  it("本人把补充转给成员时提示下次复查权限，不授予本人登录", async () => {
    const { byMember, first } = await shared("recheck");
    const work = await byMember("查项目 A @hold recheck");
    try {
      await ready("recheck");
      const front = await first("权限有变化，再查一次 @front-pass");
      await waitForRun(app, front.runId!);
      const out = (await getRun(app, work.runId!)).output;
      expect(out.accessRecheckAt).toEqual(expect.any(Number));
      expect(out.ownerLogin).toBeUndefined();
    } finally { release("recheck"); await waitForRun(app, work.runId!); }
  });

  it("routes another member immediately with a public snapshot and denies foreign run details and stopping", async () => {
    const { first, byMember, member, space } = await shared("public");
    const work = await first("公开问题 @hold public");
    const id = work.runId!;
    await ready("public");
    const child = await createRun(app, { userId: await runUser(app, id), kind: "agent", title: "私有任务标题", parentId: id, spaceId: "personal", notBefore: future });
    try {
      await addRunEvent(app, id, "plan", { entries: [{ content: "私有计划", status: "in_progress" }] });
      await addRunEvent(app, id, "tool", { id: "omem-secret", title: "私有工具标题", status: "in_progress" });
      await addRunEvent(app, id, "text", { text: "私有草稿" });
      await addMessage(app, work.thread.id, "assistant", "已经公开的一步", null, { interim: true, runId: id });
      for (const [script, answer] of [["read", "拒绝"], ["work", "拒绝"], ["stop", "只有这轮的发起人或主人"]]) {
        const follow = await byMember(`小王问进展 @front-${script}`);
        const done = await waitForRun(app, follow.runId!);
        expect(done).toMatchObject({ kind: "front", lane: `front:${work.thread.id}`, status: "done" });
        expect(done.output.answer).toContain(answer);
        const prompt = prompts().findLast(p => p.includes(`msg:${follow.messageId}`))!;
        for (const allowed of ["公开问题", "已经公开的一步", "1 块（queued 1 块）"]) expect(prompt).toContain(allowed);
        for (const hidden of ["私有计划", "私有工具标题", "私有草稿", "私有任务标题", child.id]) expect(prompt).not.toContain(hidden);
      }
      expect(prompts().findLast(p => p.includes("小王问进展 @front-read"))).toContain("这轮由别人发起：它的运行记录和会话读不到");
      // The front model gives nothing (or fails): no stock line, the person waits for the work's own answer.
      const asked = await byMember("小王再问进展 @front-empty");
      expect((await waitForRun(app, asked.runId!)).output).toEqual({ silent: true });
      expect(await answerFromChannel(app, { ...channel("public"), spaceId: space.id, text: "小王又问进展 @front-fail", userId: member.id })).toBeNull();
      expect((await frontReplies(work.thread.id)).some(m => /请再问一次/.test(m.text) || m.replyTo.includes(asked.messageId!))).toBe(false);
      const slashStop = await receive(app, { ...channel("public"), text: "/stop", userId: member.id });
      expect(slashStop.reply).toContain("只有这轮的发起人或主人");
      const joined = await first("发起人继续补充");
      expect((await getRun(app, joined.runId!)).kind).toBe("ask");
      expect((await waitForRun(app, joined.runId!)).output.steeredInto).toBe(id);
      expect((await getRun(app, id)).status).toBe("running");
    } finally { await cancelRun(app, child.id); release("public"); await waitForRun(app, id); }
  });

  it.each([false, true])("handles the author's follow-up once if work ends while the front is thinking (already passed: %s)", async passed => {
    const key = passed ? "late-passed" : "late";
    const work = await held(key);
    const text = "再核对退款渠道 @front-wait";
    const started: string[] = [];
    const reply = answerFromChannel(app, { userId: "owner", ...channel(key), text }, { onStart: id => { started.push(id); } });
    try {
      await frontWaiting();
      expect(await getRun(app, started[0])).toMatchObject({ kind: "front", status: "running" });
      if (passed) await passToTurn(app, await getRun(app, started[0]));
    } finally { work.unlock(); }
    const answer = await reply;
    const front = await getRun(app, started[0]);
    if (passed) {
      expect(front.output.handedTo).toBeUndefined();
      expect((await getRun(app, work.id)).output.steered).toEqual(front.input.messageIds);
      expect(answer).toBeNull();
      return;
    }
    expect(started).toEqual([front.id, front.output.handedTo]);
    expect(await getRun(app, started[1])).toMatchObject({ kind: "ask", lane: work.thread, status: "done",
      input: { messageIds: front.input.messageIds, answer: true } });
    expect(JSON.parse(answer!)).toMatchObject({ msgs: [text] });
    expect((await conversationMessages(app, work.thread)).filter(m => m.role === "assistant").map(m => m.runId)).toEqual([work.id, started[1]]);
  });

  it("closes another member's front that is still thinking when the work ends, without a reply", async () => {
    const { first, byMember } = await shared("over");
    const work = await first("核对退款 @hold over");
    await ready("over");
    const asked = await byMember("小王问进展 @front-wait");
    try {
      await frontWaiting();
      expect((await getRun(app, asked.runId!)).status).toBe("running");
    } finally { release("over"); }
    expect((await waitForRun(app, work.runId!)).status).toBe("done");
    const closed = await waitForRun(app, asked.runId!);
    expect(closed).toMatchObject({ kind: "front", status: "done", output: { silent: true } });
    expect((await runEvents(app, closed.id)).some(e => e.type === "status" && String((e.data as { text?: string }).text).includes("原来的工作已经结束"))).toBe(true);
    expect((await frontReplies(work.thread.id)).some(m => m.replyTo.includes(asked.messageId!))).toBe(false);
  });

  it.each(["follow", "material", "separate"] as const)("uses the turn author's others setting (%s)", async mode => {
    const { first, byMember, member } = await shared(mode);
    await updateUser(app, "owner", { settings: { sessionOthers: mode } });
    await updateUser(app, member.id, { settings: { sessionOthers: mode === "separate" ? "follow" : "separate" } });
    const hidden = await createSpace(app, { id: `hidden-${mode}`, name: "项目 B" });
    const work = await first(`核对退款 @hold ${mode}`);
    await ready(mode);
    try {
      const extra = await byMember("补核对条件 @front-pass");
      const front = await waitForRun(app, extra.runId!);
      expect(prompts().findLast(p => p.includes(`msg:${extra.messageId}`))).toContain(`别人的补充：${mode}`);
      if (mode === "separate") {
        expect(front.output.answer).toContain("设置不接收别人的补充");
        expect(front.output.passedTo).toBeUndefined();
      } else {
        expect(front.output.answer).toContain("已接到");
        const steer = readFileSync(steerLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string).findLast(p => p.includes(`msg:${extra.messageId}`))!;
        expect(steer).toContain("补充来自 小王，不是这轮的发起人");
        expect(steer).toContain(mode === "follow" ? "先用 say 向发起人确认" : "只当材料");
        expect(steer).toMatch(new RegExp(`对方看不到的空间：[^。]*${hidden.id}`));
        expect(steer).toContain("个人记忆");
        expect((await getRun(app, String(front.output.passedTo))).output.steeredInto).toBe(work.runId);
        expect((await conversationMessages(app, work.thread.id)).find(m => m.id === extra.messageId)?.meta).toMatchObject({ frontHandled: work.runId });
      }
    } finally { await updateUser(app, "owner", { settings: { sessionOthers: null } }); release(mode); await waitForRun(app, work.runId!); }
  });

  it("gives no way to split off a follow-up to one's own turn", async () => {
    const work = await held("own-follow");
    try {
      const r = await receive(app, { userId: "owner", ...channel("own-follow"), text: "你看看最近的需求呢 @front-pass" });
      expect((await waitForRun(app, r.runId!)).output.passedTarget).toBe(work.id);
      const called = lastCall();
      expect(called.tools).toContain("pass_to_turn");
      expect(called.tools).not.toContain("start_separate");
    } finally { work.unlock(); await waitForRun(app, work.id); }
  });

  it("keeps askers distinct and gives them the restricted front tools", async () => {
    const work = await held("asker", false);
    try {
      const r = await receive(app, { userId: "owner", ...channel("asker"), asker: "小林", askerId: "ou_colleague", larkSenderId: "ou_colleague", text: "问眼下进展 @front-stop" });
      const done = await waitForRun(app, r.runId!);
      expect(done).toMatchObject({ kind: "front", output: { answer: expect.stringContaining("只有这轮的发起人或主人") } });
      const called = lastCall();
      expect(called.tools).toContain("start_separate");
      expect(called.tools).not.toContain("use_owner_login");
      for (const privateTool of ["list_runs", "read_run", "work_status", "recall", "read_conversation"]) expect(called.tools).not.toContain(privateTool);
      expect((await getRun(app, work.id)).status).toBe("running");
    } finally { work.unlock(); await waitForRun(app, work.id); }
  });

  it("lends the owner's login to a colleague's turn on the owner's own message, and offers the tool to nobody else", async () => {
    const colleague = { asker: "小林", askerId: "ou_colleague", larkSenderId: "ou_colleague" };
    const first = await receive(app, { userId: "owner", ...channel("lend"), ...colleague, text: "查清项目 A 的退款差异 @hold lend" });
    await ready("lend");
    await age(first.runId!);
    try {
      const theirs = await receive(app, { userId: "owner", ...channel("lend"), ...colleague, text: "用他的权限查吧 @front-login" });
      await waitForRun(app, theirs.runId!);
      expect(lastCall().tools).not.toContain("use_owner_login");
      expect((await getRun(app, first.runId!)).output.ownerLogin).toBeUndefined();
      const mine = await receive(app, { userId: "owner", ...channel("lend"), text: "换我的权限，别一条条申请了 @front-login" });
      expect((await waitForRun(app, mine.runId!)).output.answer).toContain("已放行");
      expect(lastCall()).toMatchObject({ name: "use_owner_login", tools: expect.arrayContaining(["use_owner_login"]) });
      expect((await getRun(app, first.runId!)).output.ownerLogin).toMatchObject({ frontRunId: mine.runId });
    } finally { release("lend"); await waitForRun(app, first.runId!); }
  });

  it("uses the work space to handle a new speaker, ignoring the speaker's own override", async () => {
    const { space, first, byMember, member } = await shared("inherited");
    const headers = { authorization: `Bearer ${await createApiToken(app, "owner")}` };
    const patch = await server.inject({ method: "PATCH", url: `/api/spaces/${space.id}`, headers,
      payload: { settings: { sessionOthers: "material" } } });
    expect(patch.statusCode).toBe(200);
    await updateUser(app, member.id, { settings: { sessionOthers: "separate" } });
    const work = await first("核对退款 @hold inherited");
    await ready("inherited");
    try {
      const extra = await byMember("补核对条件 @front-pass");
      const front = await waitForRun(app, extra.runId!);
      expect(front.output.answer).toContain("已接到");
      expect(prompts().findLast(p => p.includes(`msg:${extra.messageId}`))).toContain("别人的补充：material");
      const note = readFileSync(steerLog, "utf8").trim().split("\n").findLast(p => p.includes(`msg:${extra.messageId}`));
      expect(note).toContain("只当材料");
    } finally { release("inherited"); await waitForRun(app, work.runId!); }
  });

  it("a manager can set and clear the space default without editing personal or instance preferences", async () => {
    const { space, member } = await shared("override");
    const headers = { authorization: `Bearer ${await createApiToken(app, member.id)}` };
    const path = "/api/me/sessions/settings";
    const bySpace = (id: string) => server.inject({ url: `${path}?space=${id}`, headers });
    const override = (settings: object) => server.inject({ method: "PATCH", url: `/api/spaces/${space.id}`, headers, payload: { settings } });
    const personal = (others: string | null) => server.inject({ method: "PUT", url: path, headers, payload: { others } });
    expect((await bySpace("personal")).statusCode).toBe(403);
    expect((await override({ sessionOthers: "material" })).statusCode).toBe(403);
    await addMember(app, space.id, member.id, "manager");
    expect((await override({ sessionOthers: "unknown" })).statusCode).toBe(400);
    expect((await override({ sessionOthers: "material", assist: { push: true } })).statusCode).toBe(403);
    expect((await bySpace(space.id)).json()).toMatchObject({ level: "instance", effectiveOthers: "follow", spaceOthers: null });
    expect((await override({ sessionOthers: "material", larkAccess: true })).json().settings).toMatchObject({ sessionOthers: "material" });
    expect((await bySpace(space.id)).json()).toMatchObject({ level: "space", effectiveOthers: "material", defaultOthers: "follow" });
    expect((await personal("separate")).statusCode).toBe(200);
    expect((await bySpace(space.id)).json()).toMatchObject({ level: "personal", spaceOthers: "material", effectiveOthers: "separate" });
    expect((await personal(null)).statusCode).toBe(200);
    expect((await bySpace(space.id)).json().level).toBe("space");
    const cleared = await override({ sessionOthers: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().settings).toMatchObject({ larkAccess: true, sessionOthers: null });
    expect((await bySpace(space.id)).json()).toMatchObject({ level: "instance", effectiveOthers: "follow" });
  });

  it("uses the global setting unless there is a personal override, editable only as oneself", async () => {
    const { member } = await shared("settings");
    const headers = { authorization: `Bearer ${await createApiToken(app, member.id)}` };
    const owner = { authorization: `Bearer ${await createApiToken(app, "owner")}` };
    const path = "/api/me/sessions/settings";
    const read = () => server.inject({ url: path, headers });
    const set = (url: string, payload: object, who = headers) => server.inject({ method: "PUT", url, payload, headers: who });
    const global = (others: string, who = owner) => set("/api/settings", { sessions: { others } }, who);
    expect((await read()).json()).toEqual({ others: null, defaultOthers: "follow", effectiveOthers: "follow" });
    try {
      expect((await global("material", headers)).statusCode).toBe(403);
      expect((await global("material")).statusCode).toBe(200);
      expect((await read()).json()).toEqual({ others: null, defaultOthers: "material", effectiveOthers: "material" });
      expect((await set(path, { others: "separate", userId: "owner" })).statusCode).toBe(400);
      expect((await set(path, { others: "separate" })).json()).toEqual({ others: "separate", defaultOthers: "material", effectiveOthers: "separate" });
      expect((await server.inject({ url: path, headers: owner })).json()).toEqual({ others: null, defaultOthers: "material", effectiveOthers: "material" });
      expect((await set(path, { others: null })).json()).toEqual({ others: null, defaultOthers: "material", effectiveOthers: "material" });
    } finally { await global("follow"); }
  });

  it("merges only the same sender and gives every person's next turn the unseen front exchange", async () => {
    const { first, byMember, member, space } = await shared("pair");
    const earlier = await byMember("小王先问过一件事");
    await waitForRun(app, earlier.runId!);
    const work = await first("正在核对 @hold pair");
    await ready("pair");
    try {
      const b = (text: string) => receive(app, { ...channel("pair"), spaceId: space.id, userId: member.id, text, mergeMs: 60_000 });
      const start = await b("小王前台第一问");
      expect((await b("小王前台第二问")).runId).toBe(start.runId);
      await age(work.runId!);
      const a = await receive(app, { userId: "owner", ...channel("pair"), text: "本人前台问", mergeMs: 60_000 });
      expect(a.runId).not.toBe(start.runId);
      expect((await getRun(app, a.runId!)).lane).toBe((await getRun(app, start.runId!)).lane);
      for (const r of [start, a]) await updateQueuedRun(app, r.runId!, { notBefore: new Date().toISOString() });
      await Promise.all([waitForRun(app, start.runId!), waitForRun(app, a.runId!)]);
      await addMessage(app, work.thread.id, "assistant", "自己的中途话", null, { interim: true, runId: work.runId });
      const after = new Date(Date.now() + 1000).toISOString();
      const from = (at: string) => ({ state: { lastMessageAt: at }, lastUsedAt: at });
      const aContext = await sinceLastTurn(app, work.thread.id, "owner", from((await getRun(app, work.runId!)).createdAt), after);
      expect(aContext).toContain("小王前台第一问");
      expect(aContext).toContain("本人前台问");
      expect(aContext).not.toContain("自己的中途话");
      const bContext = await sinceLastTurn(app, work.thread.id, member.id, from((await getRun(app, earlier.runId!)).createdAt), after);
      expect(bContext).toContain("小王前台第一问");
      expect(bContext).toContain(FRONT_ANSWER);
      expect(bContext).toContain("自己的中途话");
      release("pair");
      await waitForRun(app, work.runId!);
      for (const send of [first, byMember]) {
        const next = await send("下一轮问题");
        expect((await waitForRun(app, next.runId!)).status).toBe("done");
        const prompt = prompts().findLast(p => p.includes(`msg:${next.messageId}`))!;
        expect(prompt.split("小王前台第一问")).toHaveLength(2);
        expect(prompt).toContain(FRONT_ANSWER);
        if (send === first) expect(prompt).not.toContain("自己的中途话");
      }
    } finally { release("pair"); await waitForRun(app, work.runId!); }
  }, 15_000);

  it("opens an ordinary Feishu topic from the message itself for another matter in the chat", async () => {
    const key = "main-split";
    const replies: { to: string; inThread: boolean; content: string }[] = [];
    const roots: { chat: string; content: string }[] = [];
    const reactions: { to: string; type: string }[] = [];
    const bubbles: { origin_message_id: string; reply_in_thread: boolean }[] = [];
    setCotSdk({ request: async req => {
      if (req.method === "POST" && req.url.endsWith("/message_cot")) {
        bubbles.push(req.data as typeof bubbles[number]);
        return { code: 0, data: {} };
      }
      return { code: 0, data: {} };
    } });
    const reply = async (req: any) => {
      replies.push({ to: req.path.message_id, inThread: req.data.reply_in_thread, content: req.data.content });
      return { code: 0, data: { message_id: `om_split_${replies.length}`, thread_id: req.data.msg_type === "text" ? "omt_split" : undefined } };
    };
    // The main bot's channel instance, registered before the bot is set up as startLarkBot does.
    const stopLark = registerChannel(app, larkChannelInstance(app, "main"));
    await setupLarkBot(app, "main", {
      request: async () => ({ bot: { open_id: "ou_bot", app_name: "助手" } }),
      im: { message: { reply, create: async (req: any) => {
        roots.push({ chat: req.data.receive_id, content: req.data.content });
        return { code: 0, data: { message_id: "om_root" } };
      } }, messageReaction: { create: async (req: any) => {
        reactions.push({ to: req.path.message_id, type: req.data.reaction_type.emoji_type });
        return { code: 0, data: { reaction_id: `reaction_${reactions.length}` } };
      }, delete: async () => ({ code: 0 }) } },
    });
    const address = { channel: "lark", chatId: `oc_${key}`, isGroup: true, mergeMs: 0 };
    const first = await receive(app, { userId: "owner", ...address, externalMessageId: `om_work_${key}`, text: `原来的工作 @hold ${key}` });
    await ready(key);
    await age(first.runId!);
    await startedByOther(first.runId!);
    const before = [] as string[];
    const movedKey = `${key}-other`;
    let movedRunId: string | undefined;
    try {
      const answer = answerFromChannel(app, { userId: "owner", ...address, externalMessageId: `om_new_${key}`, larkSenderId: "ou_owner", text: `另一件事原话 @front-split @hold ${movedKey}` }, { onStart: id => { before.push(id); } });
      // Original channel waiter returns without waiting for the new work (below it's still held).
      expect(await answer).toBeNull();
      expect(before).toHaveLength(1);
      const front = await getRun(app, before[0]);
      const moved = front.output.movedTo as { conversationId: string; runId: string };
      movedRunId = moved.runId;
      expect(front.output.handedTo).toBe(moved.runId);
      const next = await getThread(app, moved.conversationId);
      expect(next).toMatchObject({ key: `${address.chatId}#omt_split`, title: "核对账单", settings: { links: [first.thread.id] } });
      expect(next.settings.isolatedTopic).toBeUndefined();
      await ready(movedKey);
      expect([(await getRun(app, first.runId!)).status, (await getRun(app, moved.runId)).status]).toEqual(["running", "running"]);
      expect(await getRun(app, moved.runId)).toMatchObject({ kind: "ask", lane: next.id });
      // One fixed line opens the topic; no root message, title, quotation or pointer goes into the chat.
      expect(replies).toEqual([{ to: `om_new_${key}`, inThread: true, content: JSON.stringify({ text: "收到，在这个话题里处理。" }) }]);
      expect(roots).toEqual([]);
      expect(await conversationMessages(app, first.thread.id)).toContainEqual(expect.objectContaining({ role: "assistant", text: expect.stringContaining("openThreadId=omt_split") }));
      expect(await conversationMessages(app, first.thread.id)).toContainEqual(expect.objectContaining({ role: "user", meta: expect.objectContaining({ movedTo: moved }) }));
      // 假 Agent 可能先到达等待点，飞书气泡由另一条定时器发出。
      await vi.waitFor(() => expect(bubbles).toEqual([expect.objectContaining({ origin_message_id: "om_split_1" })]));
      expect(reactions).toContainEqual({ to: "om_split_1", type: "OnIt" });
      release(movedKey);
      expect((await waitForRun(app, moved.runId)).output.channelDelivered).toBe(true);
      expect(bubbles).toHaveLength(1);
      expect(replies).toHaveLength(2);
      expect(replies[1]).toMatchObject({ to: "om_split_1", inThread: true, content: expect.stringContaining("另一件事原话") });
      release(key);
      await waitForRun(app, first.runId!);
      await setChatSettings(app, address.channel, address.chatId, { mode: "chat" });
      const follow = await receive(app, { userId: "owner", ...address, topicId: "omt_split", externalMessageId: `om_continue_${key}`, text: "接着核对" });
      expect(follow.thread.id).toBe(next.id);
      await waitForRun(app, follow.runId!);
    } finally {
      release(key); release(movedKey);
      await waitForRun(app, first.runId!);
      if (movedRunId) await waitForRun(app, movedRunId);
      stopLark();
      setCotSdk(null); setLarkBotClient("main", null);
    }
  }, 20_000);

  it("records a web or CLI move and its own answer in the new conversation", async () => {
    const work = await held("web-split");
    await startedByOther(work.id);
    try {
      const r = await ask(app, { userId: "owner", conversationId: work.thread, text: "新账单相关 @front-split" });
      const outcome = await waitForAnswerRun(app, r.runId!);
      expect(outcome.id).toBe(r.runId);
      const moved = outcome.output.movedTo as { conversationId: string; runId: string };
      expect(String(outcome.output.answer)).toContain(`#/ask/${moved.conversationId}`);
      expect(await getThread(app, moved.conversationId)).toMatchObject({ channel: "web", settings: { links: [work.thread] } });
      expect((await waitForRun(app, moved.runId)).status).toBe("done");
      expect(await conversationMessages(app, moved.conversationId)).toContainEqual(expect.objectContaining({ role: "assistant", text: expect.stringContaining("新账单相关") }));
    } finally { work.unlock(); await waitForRun(app, work.id); }
  });

  async function runningRule(chatId: string, topicId: string, rule: Record<string, unknown> = {}) {
    const r = await createRun(app, { userId: "owner", kind: "agent", lane: `rule:refund-rule:${chatId}`, title: "规则的私有标题", spaceId: "personal", notBefore: future,
      input: { rule: { id: "refund-rule", name: "退款规则", ...rule }, spec: "assistant",
        assistantScope: { userId: "owner", spaces: null, denyTools: [], lark: { chats: [chatId] } }, task: "规则的私有任务", lark: { chats: [chatId] },
        triggers: [{ messageId: "om_trigger", topicId, at: new Date().toISOString(), summary: "触发摘要：记录有差异", publicSummary: "群里公开的差异" }] } });
    await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), r.id);
    const close = () => run(app.db, "update runs set status='done' where id=?", r.id);
    const inb = { channel: "lark", chatId, isGroup: true, topicId, addressedToBot: true, mergeMs: 0 };
    return { r, close, inb };
  }

  it("routes a group mention to its rule lane and takes the added event, but not cross-chat or cross-topic mentions", async () => {
    const { r, close, inb } = await runningRule("oc_rules", "omt_refund");
    try {
      for (const changes of [{ chatId: "oc_other" }, { topicId: "omt_other" }, { addressedToBot: false }]) {
        const outside = await receive(app, { userId: "owner", ...inb, ...changes, text: "这里无对应规则", mergeMs: 60_000 });
        expect((await getRun(app, outside.runId!)).kind).toBe("ask");
        await cancelRun(app, outside.runId!);
      }
      const front = await receive(app, { userId: "owner", ...inb, text: "再核对这一笔 @front-pass", externalMessageId: "om_rule_add" });
      const res = await waitForRun(app, front.runId!);
      expect(res).toMatchObject({ kind: "front", input: { workingRunIds: [r.id] } });
      const prompt = prompts().findLast(p => p.includes(`msg:${front.messageId}`))!;
      expect(prompt).toContain("退款规则");
      expect(prompt).toContain("触发摘要：记录有差异");
      const added = await getRun(app, String(res.output.passedTo));
      expect(added).toMatchObject({ kind: "agent", lane: r.lane, input: { triggers: [expect.objectContaining({ messageId: "om_rule_add", topicId: "omt_refund", front: expect.objectContaining({ sender: "owner" }) })] } });
      expect(await takeSteering(app, r.id)).toMatch(/有人在群里 @ 机器人补充[\s\S]*再核对这一笔[\s\S]*本人直接给这条规则的指令/);
      expect(await getRun(app, added.id)).toMatchObject({ status: "cancelled", output: { steeredInto: r.id } });
    } finally { await close(); }
  });

  it("handles a rule supplement on the next rule run without opening a member ask", async () => {
    const { r, close, inb } = await runningRule("oc_rule_late", "omt_refund");
    const { member } = await shared("rule-late");
    await updateUser(app, "owner", { settings: { sessionOthers: "material" } });
    try {
      const front = await receive(app, { ...inb, text: "迟到的补充 @front-pass", userId: member.id, externalMessageId: "om_rule_late_add" });
      const done = await waitForRun(app, front.runId!);
      const added = await getRun(app, String(done.output.passedTo));
      expect(added).toMatchObject({ status: "queued", kind: "agent", lane: r.lane, input: { resumeFromRun: r.id, rule: { id: "refund-rule" } } });
      await close();
      await updateQueuedRun(app, added.id, { notBefore: new Date().toISOString() });
      expect((await waitForRun(app, added.id)).status).toBe("done");
      const prompt = prompts().findLast(p => p.includes("不要重做原事件的操作"))!;
      expect(prompt).toContain("迟到的补充");
      expect(prompt).toContain("只当材料");
      expect((await conversationMessages(app, front.thread.id)).find(m => m.id === front.messageId)?.meta).toMatchObject({ frontHandled: added.id });
    } finally { await close(); await updateUser(app, "owner", { settings: { sessionOthers: null } }); }
  });

  it("redacts rule internals and hands unrelated messages back to the same conversation", async () => {
    const { r, close, inb } = await runningRule("oc_rule_separate", "omt_refund", { mergeReply: "separate" });
    const { member } = await shared("rule-stopper");
    const controller = new AbortController();
    const remove = trackAbort(r.id, controller);
    try {
      const denied = await receive(app, { ...inb, text: "停规则 @front-stop", userId: member.id });
      const deniedResult = await waitForRun(app, denied.runId!);
      expect(deniedResult.output.answer).toContain("只有主人可以停止规则");
      expect(controller.signal.aborted).toBe(false);
      const memberPrompt = prompts().findLast(p => p.includes(`msg:${denied.messageId}`))!;
      expect(memberPrompt).toContain("群里公开的差异");
      for (const hidden of ["规则的私有标题", "规则的私有任务", "触发摘要：记录有差异", "退款规则"]) expect(memberPrompt).not.toContain(hidden);
      const hops: string[] = [];
      const answer = await answerFromChannel(app, { userId: "owner", ...inb, text: "和规则无关 @front-hand" }, { onStart: id => { hops.push(id); } });
      expect(JSON.parse(answer!).msgs).toEqual(["和规则无关 @front-hand"]);
      expect(hops).toHaveLength(2);
      expect((await getRun(app, hops[0])).output.handedTo).toBe(hops[1]);
      expect(await getRun(app, hops[1])).toMatchObject({ kind: "ask", lane: denied.thread.id });
      const stopped = await receive(app, { userId: "owner", ...inb, text: "停止规则 @front-stop" });
      expect((await waitForRun(app, stopped.runId!)).output.answer).toContain("已要求停止");
      expect(controller.signal.aborted).toBe(true);
    } finally { remove(); await close(); }
  });

  it("requires the target when a rule and an ask are both running in the same scope", async () => {
    const { r, close, inb } = await runningRule("oc_two", "omt_two");
    const ask = await receive(app, { userId: "owner", ...inb, addressedToBot: false, text: "主助手另一个工作 @hold two" });
    await ready("two");
    try {
      const choose = await receive(app, { userId: "owner", ...inb, text: "未选目标 @front-pass" });
      const result = await waitForRun(app, choose.runId!);
      expect(result.input.workingRunIds).toEqual([ask.runId, r.id]);
      expect(result.output.answer).toContain("请用 run_id 指定");
      const pass = await receive(app, { userId: "owner", ...inb, text: `补充给规则 @front-pass @target ${r.id}` });
      const done = await waitForRun(app, pass.runId!);
      expect(done.output.passedTarget).toBe(r.id);
      expect(await takeSteering(app, r.id)).toContain("补充给规则");
      expect((await getRun(app, ask.runId!)).output.steered).toBeUndefined();
    } finally { release("two"); await waitForRun(app, ask.runId!); await close(); }
  });

  it("replies under the new Feishu message with OnIt but no thinking bubble", async () => {
    const replies: { to: string; content: string }[] = [], reactions: { to: string; type: string }[] = [], bubbles: string[] = [];
    const sdk = (name = ""): any => new Proxy(() => {}, {
      get: (_, k) => typeof k !== "string" || k === "then" ? undefined : sdk(`${name}.${k}`),
      apply: async (_, __, [req]) => {
        if (name === ".request" && req.url.includes("/bot/v3/info")) return { bot: { open_id: "ou_bot", app_name: "助手" } };
        if (name === ".im.message.reply") {
          replies.push({ to: req.path.message_id, content: req.data.content });
          return { code: 0, data: { message_id: `om_reply_${replies.length}` } };
        }
        if (name === ".im.messageReaction.create") {
          reactions.push({ to: req.path.message_id, type: req.data.reaction_type.emoji_type });
          return { code: 0, data: { reaction_id: `reaction_${reactions.length}` } };
        }
        return { code: 0, data: {} };
      },
    });
    setCotSdk({ request: async req => {
      if (req.method === "POST" && req.url.endsWith("/message_cot")) {
        bubbles.push((req.data as { origin_message_id: string }).origin_message_id);
        return { code: 0, data: { cot_id: "cot_work", message_id: "om_cot_work" } };
      }
      return { code: 0, data: { items: [] } };
    } });
    const bot = await setupLarkBot(app, "main", sdk());
    const lark = (id: string, text: string) => bot.message({ sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: { message_id: id, chat_id: "oc_front", chat_type: "p2p", message_type: "text", create_time: String(Date.now()), content: JSON.stringify({ text }) } });
    try {
      await lark("om_work", "查项目 A @hold lark");
      await ready("lark");
      const working = (await listRuns(app, { kind: "ask", status: "running", limit: 20 })).find(r => r.title.includes("@hold lark"))!;
      await age(working.id);
      await lark("om_front", "查到哪了？");
      await vi.waitFor(() => expect(replies.find(r => r.to === "om_front")?.content).toContain(FRONT_ANSWER), { timeout: 5000 });
      expect(replies.find(r => r.to === "om_front")?.content).toMatch(/id r\w+.*fake/);
      expect(reactions).toContainEqual({ to: "om_front", type: "OnIt" });
      expect(bubbles).not.toContain("om_front");
      expect((await getRun(app, working.id)).status).toBe("running");
    } finally { release("lark"); await bot.settled(); setCotSdk(null); setLarkBotClient("main", null); }
  });

  it.each([false, true])("applies guest execution access to a front turn (module disabled: %s)", async disabled => {
    const key = `guest-front-${disabled}`;
    const work = await held(key);
    const config = testLarkConfig(app).guests;
    const runRole = vi.spyOn(runner, "runRole");
    try {
      testLarkConfig(app).guests = { ...config, fullAccess: true };
      syncModules({ modules: { disabled: disabled ? ["lark"] : [] } });
      const front = await receive(app, { userId: "owner", ...channel(key), text: "项目 A 的退款进展怎样？", asker: "小王", askerId: "ou_guest" });
      const done = await waitForRun(app, front.runId!);
      expect(done).toMatchObject({ kind: "front", status: "done", output: { answer: FRONT_ANSWER } });
      const request = runRole.mock.calls.find(([, input]) => input.runId === done.id)?.[1];
      expect(request?.guestTurn).toBe(true);
      expect(request?.fullAccess).toBe(!disabled);
    } finally {
      syncModules({});
      testLarkConfig(app).guests = config;
      runRole.mockRestore();
      work.unlock();
      await waitForRun(app, work.id);
    }
  });
});

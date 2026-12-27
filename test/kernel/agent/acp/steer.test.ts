import { describe, expect, it } from "vitest";
import { receive, registerThreadSender } from "../../../../src/kernel/agent/session/inbox.ts";
import { getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { mayStayQuiet } from "../../../../src/loops/chat/quiet.ts";
import { injectSteering, takeSteering } from "../../../../src/loops/chat/steer.ts";
import { fireWake } from "../../../../src/loops/supervise/wakes.ts";
import { listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { one, run } from "../../../../src/core/db.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { testApp } from "../../../helpers.ts";

describe("messages sent while a turn runs", () => {
  it("reach the running turn at its next tool call instead of waiting for a turn of their own", async () => {
    const app = await testApp();
    const first = await receive(app, { userId: "owner", channel: "web", conversationId: "c_steer", text: "查一下登录失败的原因" });
    await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
    await setRunOutput(app, first.runId!, { personalTurn: true });
    // Nothing waits yet: no tool call picks anything up.
    expect(await takeSteering(app, first.runId!)).toBeNull();

    const extra = await receive(app, { userId: "owner", channel: "web", conversationId: "c_steer", text: "顺便看看是不是只有安卓端" });
    expect(extra.runId).not.toBe(first.runId);
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: first.runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    const r = await callTool(ctx, "list_spaces", {});
    expect(r.text).toContain("你工作期间收到的新消息");
    expect(r.text).toContain("顺便看看是不是只有安卓端");
    expect(r.text).toContain("问进度或现在就能答：立刻用 say");
    expect(r.text).toContain("最后的回答要一并回应这些消息");
    expect(r.text).toContain("另一件事：用 say 说一声什么时候看");

    // The waiting turn had only that message: it is dropped, and says which turn took it.
    const dropped = await getRun(app, extra.runId!);
    expect(dropped.status).toBe("cancelled");
    expect(dropped.output.steeredInto).toBe(first.runId);
    expect((await getRun(app, first.runId!)).output.steered).toEqual([extra.messageId]);
    expect((await one<{ run_id: string }>(app.db, "select run_id from messages where id = ?", extra.messageId))?.run_id).toBe(first.runId);
    // Handed over once.
    expect((await callTool(ctx, "list_spaces", {})).text).not.toContain("你工作期间收到的新消息");
    app.db.close();
  });

  it("include a wake that lands while the turn runs, such as an approved command, instead of a turn behind it", async () => {
    const app = await testApp();
    const first = await receive(app, { userId: "owner", channel: "web", conversationId: "c_wake_steer", text: "申请权限后执行" });
    await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
    const w = await fireWake(app, { note: "本人已批准命令 `tool apply`，请原样重新执行", target: { conversationId: "c_wake_steer" }, setBy: { runId: first.runId!, agent: "命令审批" }, setAt: new Date().toISOString() });
    expect((await getRun(app, w.runId!)).status).toBe("queued");
    const taken = await takeSteering(app, first.runId!);
    expect(taken).toContain("唤醒（之前设的，不是本人说的）");
    expect(taken).toContain("请原样重新执行");
    expect(taken).toContain("结合它们继续当前的工作，不用停下重来；和正在做的事冲突时以新消息为准。最后的回复要一并回应它们。");
    expect(taken).not.toContain("立刻用 say");
    const dropped = await getRun(app, w.runId!);
    expect(dropped.status).toBe("cancelled");
    expect(dropped.output.steeredInto).toBe(first.runId);
    // The run list says where it went.
    expect((await listRuns(app, { brief: true })).find((r) => r.id === w.runId)?.output.steeredInto).toBe(first.runId);
    app.db.close();
  });

  it("gives immediate steering the same say instructions and replies under the added question", async () => {
    const app = await testApp();
    const chat = { channel: "lark", chatId: "oc_injected", topicId: "omt_injected", isGroup: true, mergeMs: 0 };
    const first = await receive(app, { userId: "owner", ...chat, externalMessageId: "om_first", text: "查一下退款规则" });
    await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
    await setRunOutput(app, first.runId!, { personalTurn: true });
    const extra = await receive(app, { userId: "owner", ...chat, externalMessageId: "om_extra", text: "查到哪了？" });
    expect(await injectSteering(app, first.runId!, async text => {
      expect(text).toContain("查到哪了？");
      expect(text).toContain("问进度或现在就能答：立刻用 say");
      return "injected";
    })).toBe(true);
    expect((await getRun(app, extra.runId!)).output.steeredInto).toBe(first.runId);
    const sent: Record<string, unknown>[] = [];
    const unregister = registerThreadSender("lark", async (_thread, _text, meta) => { sent.push(meta); });
    try {
      const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: first.runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
      await callTool(ctx, "say", { text: "已核对退款规则" });
      expect(sent).toEqual([expect.objectContaining({ replyTo: [first.messageId, extra.messageId], larkReplyTo: "om_extra", larkInThread: true })]);
    } finally { unregister(); app.db.close(); }
  });

  it("工作轮停止以后才收到插话回执，保留下一轮及原来的消息归属", async () => {
    const app = await testApp();
    try {
      const send = (text: string) => receive(app, { userId: "owner", channel: "web", conversationId: "c_late_ack", text });
      const first = await send("核对退款");
      await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
      const extra = await send("也核对账期");
      const got = await injectSteering(app, first.runId!, async () => {
        await run(app.db, "update runs set status = 'cancelled' where id = ?", first.runId);
        return "injected";
      });
      expect((await getRun(app, extra.runId!)).status).toBe("queued");
      expect((await getRun(app, first.runId!)).output.steered).toBeUndefined();
      expect((await one<{ run_id: string }>(app.db, "select run_id from messages where id = ?", extra.messageId))?.run_id).toBe(extra.runId);
      expect(got).toBe(false);
    } finally { app.db.close(); }
  });

  it.each([false, true])("本人在关注处理期间插话，工作轮或下一轮要回答（已静默 %s）", async quiet => {
    const app = await testApp();
    try {
      const send = (text: string, speaker?: string) => receive(app, { userId: "owner", channel: "listen", conversationId: "c_watch_steer", text, speaker });
      const first = await send("项目 A 有新进展", "小林");
      await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
      const working = () => getRun(app, first.runId!);
      expect(await mayStayQuiet(app, await working())).toBe(true);
      if (quiet) await setRunOutput(app, first.runId!, { stayQuiet: "已处理" });
      const extra = await send("进度如何？");
      const taken = await takeSteering(app, first.runId!);
      if (quiet) {
        expect(taken).toBeNull();
        expect((await getRun(app, extra.runId!)).status).toBe("queued");
      } else {
        expect(taken).toContain("进度如何");
        expect((await getRun(app, extra.runId!)).output.steeredInto).toBe(first.runId);
        expect(await mayStayQuiet(app, await working())).toBe(false);
      }
    } finally { app.db.close(); }
  });

  it("leave the turn that takes over when a turn switches its own AI", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "other", name: "other", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
    const first = await receive(app, { userId: "owner", channel: "web", conversationId: "c_switch", text: "换个 AI 再查" });
    await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: first.runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    // The turn hands itself to another AI: the run that does it again waits in the same lane with the same message.
    const r = await callTool(ctx, "switch_run_ai", { run_id: first.runId, execution: { profile: "other", source: "user", reason: "本人要换" } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toContain("你工作期间收到的新消息");
    const next = String((await getRun(app, first.runId!)).output.replacedBy);
    expect((await getRun(app, next)).status).toBe("queued");
    expect((await getRun(app, next)).output.steeredInto).toBeUndefined();
    // Nor at a later tool call while the old turn winds down.
    expect(await takeSteering(app, first.runId!)).toBeNull();
    expect((await getRun(app, next)).status).toBe("queued");
    app.db.close();
  });

  it("from the owner, narrower people and guests wait for a turn of their own", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    await createSpace(app, { id: "hr", name: "人事", kind: "project" });
    const wang = await createUser(app, { id: "wang", name: "小王" }), li = await createUser(app, { id: "li", name: "小李" });
    await addMember(app, "shop", wang.id); await addMember(app, "hr", wang.id); await addMember(app, "shop", li.id);
    const chat = { channel: "lark", chatId: "oc_join", isGroup: true, spaceId: "personal", mergeMs: 0 };
    const first = await receive(app, { ...chat, userId: wang.id, text: "查一下首页访问" });
    await run(app.db, "update runs set status = 'running' where id = ?", first.runId);
    // The owner's note would lose the owner's own tools inside 小王's turn: it gets a turn of its own.
    const owner = await receive(app, { userId: "owner", ...chat, text: "把图发群里" });
    expect(await takeSteering(app, first.runId!)).toBeNull();
    expect((await getRun(app, owner.runId!)).status).toBe("queued");
    await run(app.db, "update runs set status = 'cancelled' where id = ?", owner.runId);
    // 小李 sees less than 小王: his words get a turn of his own.
    const li1 = await receive(app, { ...chat, userId: li.id, text: "人事那边也查下" });
    expect(await takeSteering(app, first.runId!)).toBeNull();
    expect((await getRun(app, li1.runId!)).status).toBe("queued");
    app.db.close();
  });

  it("merge into a waiting turn only under the same rule", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    const wang = await createUser(app, { id: "wang2", name: "小王" });
    await addMember(app, "shop", wang.id);
    const chat = { channel: "lark", chatId: "oc_wait", isGroup: true, spaceId: "personal", mergeMs: 60_000 };
    const first = await receive(app, { ...chat, userId: wang.id, text: "查一下首页访问" });
    const more = await receive(app, { ...chat, userId: wang.id, text: "也看下移动端" });
    expect(more).toMatchObject({ merged: true, runId: first.runId });
    // The owner's words keep the owner's permissions: a turn of their own.
    const owner = await receive(app, { userId: "owner", ...chat, text: "把图发群里" });
    expect(owner.merged).toBe(false);
    // A colleague who is not a user, asking through the owner's turn, never joins someone else's.
    const guest = await receive(app, { userId: "owner", ...chat, asker: "访客小张", text: "我也想问" });
    expect(guest.merged).toBe(false);
    app.db.close();
  });
});

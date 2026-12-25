import { describe, expect, it, vi } from "vitest";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { __testHandlers, createRun, runUser, getRun, queueReason, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { expireTemporaryRules, fireWake, pendingWakes, returnChildReport, wakeTime, type WakeInput } from "../../../src/loops/supervise/wakes.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { listRules, saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { renderMessages } from "../../../src/kernel/agent/session/sessions.ts";
import { testApp } from "../../helpers.ts";

/** A conversation with a run of the assistant (or of a profile) in it. */
async function working(input: Record<string, unknown> = {}) {
  const app = await testApp();
  const t = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "ask", "personal", "running", "t", JSON.stringify({ conversationId: t.id, ...input }), new Date().toISOString());
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  return { app, thread: t, runId, ctx };
}
const message = (text: string, sender: RuleEvent["sender"] = { name: "小王", kind: "user" }): RuleEvent => ({
  key: `lark:${Math.random()}`,
  kind: "message",
  at: new Date().toISOString(),
  chat: { id: "oc_release", name: "项目 A 发布群", kind: "group" },
  sender,
  message: { id: `om_${Math.random().toString(36).slice(2, 8)}`, text, type: "text", mentionsOwner: false, mentionsBot: false, topicId: null },
  via: "capture",
});
const inputOf = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", id))!.input);

describe("wake-ups", () => {
  it("hands a run_agent report back to the assistant after the handing turn, unless that turn read it", async () => {
    const { app, thread, runId } = await working();
    const wakeHandler = __testHandlers.get("wake")!;
    const fire = async (id: string) => wakeHandler({ app, run: await getRun(app, id) } as never) as Promise<Record<string, unknown>>;
    const child = await createRun(app, { userId: await runUser(app, runId), kind: "agent", title: "调查", spaceId: "personal", parentId: runId, input: { spec: "investigator", task: "查导出", threadId: thread.id } });
    const back = await returnChildReport(app, { id: child.id, parentId: runId }, thread.id, "investigator", "查导出", "导出用了旧模板。");
    expect(await inputOf(app, back.id)).toMatchObject({ childReport: { runId: child.id, parentId: runId }, onRunEnd: { runId } });
    // Nothing goes to the conversation by itself; it waits for the handing turn.
    expect(await threadMessages(app, thread.id)).toHaveLength(0);
    await run(app.db, "update runs set status='done', finished_at=? where id=?", new Date().toISOString(), child.id);
    expect(await queueReason(app, await getRun(app, back.id))).toContain(`等交办它的那一轮 ${runId} 结束`);
    await run(app.db, "update runs set status='done', finished_at=? where id=?", new Date().toISOString(), runId);
    const fired = await fire(back.id);
    expect(await inputOf(app, String(fired.runId))).toMatchObject({ conversationId: thread.id, wake: true });
    // The conversation keeps only the report (folded on the page); the assistant's turn sees the instructions too.
    const note = (await threadMessages(app, thread.id)).at(-1)!;
    expect(note.text).toBe("导出用了旧模板。");
    expect(note.meta.wake).toMatchObject({ report: { agent: "investigator", runId: child.id } });
    const seen = await renderMessages([note], app);
    expect(seen).toContain("investigator 交回的报告（宿主转交，不是本人说的）");
    expect(seen).toContain("stay_quiet");
    expect(seen).toContain("导出用了旧模板。");
    expect(seen).not.toContain("设的唤醒");
    // Older notes kept everything in the text and render as before.
    const old = { ...note, text: "旧说明 stay_quiet。\n\n旧报告", meta: { wake: { note: "旧说明" } } };
    expect(await renderMessages([old], app)).toContain("唤醒（之前设的，不是本人说的）");
    expect(await renderMessages([old], app)).toContain("旧说明 stay_quiet。\n\n旧报告");

    // The handing turn read the finished report itself: no extra turn.
    const second = await dbTurn(async () => {
      const second = await createRun(app, { userId: await runUser(app, runId), kind: "agent", title: "调查二", spaceId: "personal", parentId: runId, input: { spec: "investigator", task: "再查", threadId: thread.id } });
      await run(app.db, "update runs set status='done', finished_at=? where id=?", new Date(Date.now() - 1000).toISOString(), second.id);
      return second;
    });
    await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", runId, 99, new Date().toISOString(), "tool", JSON.stringify({ type: "tool", title: "mcp.omem.read_run", status: "completed", input: { arguments: { run_id: second.id } } }));
    const skipped = await fire((await returnChildReport(app, { id: second.id, parentId: runId }, thread.id, "investigator", "再查", "没有新东西。")).id);
    expect(skipped.summary).toContain("已经读过");
    expect(await threadMessages(app, thread.id)).toHaveLength(1);
  });

  it("waits for the exact coding round, deduplicates by purpose, and wakes on failure", async () => {
    const { app, thread, runId, ctx } = await working();
    const code = await createRun(app, { userId: "owner", kind: "code", title: "项目 A", spaceId: "personal" });
    const other = await createRun(app, { userId: "owner", kind: "code", title: "项目 B", spaceId: "personal" });
    const notify = { run_id: code.id, purpose: "核对检查结果" };
    const first = await callTool(ctx, "wake", { note: "看检查结果", on_run_end: notify });
    const id = /已设唤醒 (\S+)：/.exec(first.text)![1];
    expect((await callTool(ctx, "wake", { note: "再看一遍", on_run_end: notify })).text).toContain(id);
    expect(await callTool(ctx, "wake", { note: "等其他交办", on_run_end: { ...notify, run_id: other.id } })).toMatchObject({ isError: false });
    expect((await callTool(ctx, "wake", { note: "看进展", on_run_end: { run_id: runId } })).isError).toBe(true);
    const waits = await pendingWakes(app, { conversationId: thread.id });
    expect(waits).toHaveLength(2);
    expect(waits.every(w => w.kind === "event")).toBe(true);
    await callTool(ctx, "cancel_wake", { id: waits.find(w => w.id !== id)!.id });
    await run(app.db, "update runs set status='done' where id in (?,?)", runId, other.id);
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    __testHandlers.set("code", async () => { await gate; throw new Error("虚构的检查失败"); });
    __testHandlers.set("ask", async () => ({ quiet: true }));
    try {
      await startWorker(app);
      await vi.waitFor(async () => expect((await getRun(app, code.id)).status).toBe("running"));
      expect((await getRun(app, id)).status).toBe("queued");
      expect(await threadMessages(app, thread.id)).toHaveLength(0);
      release();
      const wake = await waitForRun(app, id);
      expect(wake.status).toBe("done");
      expect((await getRun(app, code.id)).status).toBe("failed");
      expect((await threadMessages(app, thread.id)).map(m => m.text)).toEqual([expect.stringContaining(`编码轮次 ${code.id} 已结束（failed）`)]);
      expect((await waitForRun(app, String(wake.output.runId))).status).toBe("done");
    } finally { release(); stopWorker(); }
  });

  it.each(["alert-checker", "assistant"])("keeps %s own follow-up in its original space and authorized topic", async (spec) => {
    const { app, ctx, runId } = await working();
    await createSpace(app, { id: "project-a", name: "项目 A" });
    saveAgentSpec(app, { name: "alert-checker", description: "复查", prompt: "复查指标" }, "user");
    const origin = { spec, assistantScope: { spaces: ["project-a"], userId: "owner", denyTools: ["save_rule"], lark: { chats: ["oc_alert"], draft: true } }, denyTools: ["meeting_send"], replyAt: { chatId: "oc_alert", messageId: "om_alert" }, rule: { id: "rule_alert", name: "报警" }, lark: { chats: ["oc_alert"], draft: true, urgent: false } };
    await run(app.db, "update runs set input=?,output=?,user_id=?,space_id=? where id=?", JSON.stringify(origin), JSON.stringify({ sessionId: "session_alert" }), "owner", "project-a", runId);
    const r = await callTool(ctx, "wake", { after: "5m", note: "按原规则过滤条件复查" });
    const id = /已设唤醒 (\S+)：/.exec(r.text)![1];
    const fired = await fireWake(app, await inputOf(app, id));
    expect(await inputOf(app, fired.runId!)).toMatchObject({ ...origin, wake: true, resumeSessionId: "session_alert" });
    expect(await one(app.db, "select space_id,user_id from runs where id=?", fired.runId!)).toEqual({ space_id: "project-a", user_id: "owner" });
    // A different profile cannot borrow a resume id to acquire the sender's permissions/session.
    const other = await fireWake(app, { ...await inputOf(app, id), target: { spec: "other-checker", resumeRunId: runId } });
    const otherInput = await inputOf(app, other.runId!);
    for (const key of ["lark", "replyAt", "rule", "resumeSessionId", "assistantScope", "denyTools"]) expect(otherInput[key]).toBeUndefined();
  });

  it("wakes the conversation's agent later with its note, at most five pending, cancellable", async () => {
    const { app, thread, ctx } = await working();
    const r = await callTool(ctx, "wake", { after: "20m", note: "看 CI 有没有跑完，跑完了告诉本人结果" });
    expect(r.text).toMatch(/已设唤醒 (\S+)：/);
    const id = /已设唤醒 (\S+)：/.exec(r.text)![1];
    const queued = (await one<{ status: string; not_before: string }>(app.db, "select status, not_before from runs where id = ?", id))!;
    expect(queued.status).toBe("queued");
    expect(Date.parse(queued.not_before) - Date.now()).toBeGreaterThan(19 * 60_000);
    expect((await callTool(ctx, "cancel_wake", {})).text).toContain("看 CI 有没有跑完");
    for (let i = 0; i < 4; i++) await callTool(ctx, "wake", { after: "1h", note: `第 ${i} 个` });
    expect((await callTool(ctx, "wake", { after: "1h", note: "第六个" })).isError).toBe(true);
    await callTool(ctx, "cancel_wake", { id });
    expect(await pendingWakes(app, { conversationId: thread.id })).toHaveLength(4);
    expect(() => wakeTime("8d")).toThrow(/7 天/);
    expect(() => wakeTime("10s")).toThrow(/一分钟/);

    // Time is up: a note in the conversation (not the owner's words) and a turn for its agent.
    const w = await inputOf(app, id) as WakeInput;
    const fired = await fireWake(app, w);
    const turn = await inputOf(app, fired.runId!);
    expect(turn).toMatchObject({ conversationId: thread.id, wake: true });
    const note = (await threadMessages(app, thread.id)).at(-1)!;
    expect(note).toMatchObject({ role: "assistant", meta: { wake: { note: "看 CI 有没有跑完，跑完了告诉本人结果" } } });
    expect(turn.messageIds).toEqual([note.id]);
  });

  it("does not wake when the owner already replied (if asked), and can wake another agent with the result coming back here", async () => {
    const { app, thread, ctx, runId } = await working();
    saveAgentSpec(app, { name: "release-checker", description: "看发布", prompt: "看发布。" }, "user");
    const w: WakeInput = { note: "半小时没回就再问一次", target: { conversationId: thread.id }, setBy: { runId, agent: "助理" }, setAt: new Date(Date.now() - 60_000).toISOString(), skipIfOwnerSpoke: true };
    await addMessage(app, thread.id, "user", "我看到了，晚点回", null, {});
    expect(await fireWake(app, w)).toEqual({ skipped: "本人之后已经说过话" });
    const other = await callTool(ctx, "wake", { after: "2h", note: "检查发布单状态", agent: "release-checker" });
    const id = /已设唤醒 (\S+)：/.exec(other.text)![1];
    const r = await fireWake(app, await inputOf(app, id));
    expect(await inputOf(app, r.runId!)).toMatchObject({ spec: "release-checker", threadId: thread.id });
    expect((await inputOf(app, r.runId!)).task).toContain("检查发布单状态");
  });

  it("wakes on a matching message through a temporary rule, once, and the rule disappears", async () => {
    const { app, thread, ctx } = await working();
    const r = await callTool(ctx, "wake", { note: "小王发了发布单就检查里面的回滚方案", on_message: { chat_id: "oc_release", contains: "发布单" } });
    expect(r.isError).toBeFalsy();
    const [rule] = (await listRules(app)).filter((x) => x.temporary);
    expect(rule.temporary).toMatchObject({ once: true, setBy: { agent: "助理" } });
    expect(await pendingWakes(app)).toEqual([expect.objectContaining({ id: rule.id, kind: "event" })]);
    // Bots and messages without the words do not wake it.
    await dispatchRuleEvent(app, message("发布单在这里", { name: "发布机器人", kind: "bot" }));
    await dispatchRuleEvent(app, message("今天不发了"));
    expect(await all(app.db, "select id from runs where json_extract(input, '$.wake') = 1")).toHaveLength(0);
    await dispatchRuleEvent(app, message("发布单：https://example.com/r/1"));
    const turns = await all<{ input: string }>(app.db, "select input from runs where kind = 'ask' and json_extract(input, '$.wake') = 1");
    expect(turns).toHaveLength(1);
    expect(JSON.parse(turns[0].input).conversationId).toBe(thread.id);
    expect((await threadMessages(app, thread.id)).at(-1)!.text).toContain("发布单：https://example.com/r/1");
    expect((await listRules(app)).filter((x) => x.temporary)).toHaveLength(0);
  });

  it("drops expired temporary rules and keeps wake actions out of ordinary rules", async () => {
    const { app, ctx } = await working();
    await callTool(ctx, "wake", { note: "看他说什么", on_message: { chat_id: "oc_release", from: "小王", expires: "2h" } });
    expect(await expireTemporaryRules(app, new Date(Date.now() + 3 * 3600_000).toISOString())).toBe(1);
    expect(await listRules(app)).toHaveLength(0);
    await expect(() => saveRule(app, { name: "x", description: "x", enabled: true, conditions: { field: "chat.id", op: "equals", value: "oc_x" }, judge: "code", actions: [{ type: "wake", note: "x", target: {} }] })).rejects.toThrow(/临时规则/);
    expect((await callTool(ctx, "wake", { note: "没条件", on_message: { chat_id: "oc_release" } })).isError).toBe(true);
  });
});

import { expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { __testHandlers, createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import "../../../src/kernel/agent/jobs.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { addMessage, createThread, getThread } from "../../../src/kernel/agent/session/threads.ts";
import { run } from "../../../src/core/db.ts";
import { mayStayQuiet } from "../../../src/loops/chat/quiet.ts";
import { recheckAnswer } from "../../../src/loops/chat/awareness.ts";

it("continues a saved answer check and returns its completed answer on another restart", async () => {
  const first = await testApp();
  const r = await createRun(first, { userId: "owner", kind: "agent", spaceId: "personal", title: "核对示例结论" });
  await setRunOutput(first, r.id, { awareness: { recheckedAt: new Date().toISOString(), pendingRecheck: { prompt: "按新材料核对旧结论", draft: "旧结论" } } });
  first.db.close();
  const next = await testApp(first.home);
  let calls = 0;
  const rerun = async (prompt: string) => { calls++; expect(prompt).toBe("按新材料核对旧结论"); return "更新后的结论"; };
  const ctx = { app: next, run: await getRun(next, r.id), event() {}, signal: new AbortController().signal };
  try {
    expect(await recheckAnswer(ctx, "另一个草稿", rerun)).toBe("更新后的结论");
    expect(await recheckAnswer(ctx, "旧结论", rerun)).toBe("更新后的结论");
    expect(calls).toBe(1);
    expect(((await getRun(next, r.id)).output.awareness as { pendingRecheck: unknown }).pendingRecheck).toBeNull();
  } finally { next.db.close(); }
});

async function pendingThread(app: Awaited<ReturnType<typeof testApp>>) {
  const { id } = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
  const second = await addMessage(app, id, "user", "再查项目 B");
  const first = await addMessage(app, id, "user", "先查项目 A");
  // 恢复历史时写入顺序和消息时间可能不同。这两条之后还有大量命令。
  await run(app.db, "update messages set created_at = ? where id = ?", "2025-01-01T00:00:00.000Z", first);
  const commands = Array.from({ length: 400 }, (_, i) => [`cmd-${i}`, id, new Date(Date.now() + 1000 + i).toISOString()]);
  await run(app.db, `insert into messages(id,conversation_id,created_at,role,text,meta) values ${commands.map(() => `(?,?,?,'user','/status','{"command":true}')`).join(",")}`, ...commands.flat());
  return { id, first, second };
}

it("运行排队时又收了 400 条消息，仍按时间顺序回答原问题，并且只读本会话", async () => {
  const app = await testApp();
  const turn = vi.spyOn(sessions, "threadTurn").mockResolvedValue({ text: "已核对两个项目。", mode: "fresh", agent: "fake", profileId: "fake" });
  try {
    const { id, first, second } = await pendingThread(app);
    const wake = await addMessage(app, id, "assistant", "复查进度", null, { wake: true });
    const mixed = await createRun(app, { kind: "ask", userId: "owner", lane: id, title: "混合批次", input: { conversationId: id, messageIds: [first, wake] }, taken: true });
    expect(await mayStayQuiet(app, mixed)).toBe(false);
    const other = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const outside = await addMessage(app, other.id, "user", "其他会话的消息");
    const ask = async (input: Record<string, unknown>) => {
      const job = await createRun(app, { kind: "ask", userId: "owner", title: "排队的问题", lane: id, input: { conversationId: id, ...input }, taken: true });
      return __testHandlers.get("ask")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    };
    await ask({ messageIds: [second, outside, first, second, "missing"] });
    expect(turn.mock.calls[0]?.[2].map(m => m.id)).toEqual([first, second]);
    await ask({ messageId: first });
    expect(turn.mock.calls[1]?.[2].map(m => m.id)).toEqual([first]);
    expect(await ask({ messageIds: [outside, "missing"] })).toMatchObject({ skipped: "消息已不存在" });
    expect(await ask({})).toMatchObject({ skipped: "消息已不存在" });
    expect(turn).toHaveBeenCalledTimes(2);
  } finally { turn.mockRestore(); app.db.close(); }
});

it("命令不占摘要的消息名额，只有命令时不再整理", async () => {
  const app = await testApp();
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "两个项目都要查。", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } });
  try {
    const { id } = await pendingThread(app);
    expect(await sessions.maybeSummarize(app, id, 3)).toBeNull();
    const job = await sessions.maybeSummarize(app, id, 2);
    expect(job).not.toBeNull();
    await __testHandlers.get("thread-summary")!({ app, run: job!, signal: new AbortController().signal, event() {}, output() {} });
    const task = model.mock.calls[0]?.[1].task;
    expect(task).toMatch(/先查项目 A[\s\S]*再查项目 B/);
    expect(task).not.toContain("/status");
    expect((await getThread(app, id)).summary).toBe("两个项目都要查。");
    await run(app.db, "update runs set status = 'done' where id = ?", job!.id);
    expect(await sessions.maybeSummarize(app, id, 1)).toBeNull();
  } finally { model.mockRestore(); app.db.close(); }
});

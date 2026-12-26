import { expect, it, vi } from "vitest";
import { answerAsk, createAsk, lapseAsk } from "../../../../../src/kernel/asks/asks.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { applyAiSpec } from "../../../../../src/kernel/agent/backends/ai-command.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { registerLarkAsks, releaseDeferredAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { testApp } from "../../../../helpers.ts";

it("holds background cards until morning, sends live questions and approvals, skips settled asks", async () => {
  const app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-04-01T02:50:00+08:00"));
  const post = vi.fn(async () => ({ code: 0, data: { message_id: "om_card" } }));
  registerLarkAsks(app, () => "ou_owner");
  setLarkClient({ im: { message: { create: post, patch: async () => ({ code: 0 }) } } });
  try {
    const proposal = () => createAsk(app, { userId: "owner", runId: null, question: "建成工作线？", context: { handler: "line-propose" } });
    const waiting = await proposal();
    const answered = await proposal();
    const lapsed = await proposal();
    const background = await createRun(app, { userId: "owner", kind: "ask", title: "定时整理", trigger: { via: "schedule" } });
    await run(app.db, "update runs set status='running' where id=?", background.id);
    await createAsk(app, { userId: "owner", runId: background.id, question: "补充哪一项？" });
    const state = () => one(app.db, "select json_extract(context,'$.deferredUntil') later, json_extract(context,'$.sentAt') sent from asks where id=?", waiting.id);
    expect(await state()).toEqual({ later: "2026-04-01T01:00:00.000Z", sent: null });
    expect(post).toHaveBeenCalledTimes(0);
    const live = await createRun(app, { userId: "owner", kind: "ask", title: "当轮", trigger: { via: "chat", by: { key: "user:owner", name: "你" } } });
    await run(app.db, "update runs set status='running' where id=?", live.id);
    await createAsk(app, { userId: "owner", runId: live.id, question: "选哪天？" });
    await createAsk(app, { userId: "owner", runId: null, kind: "approval", question: "批准？" });
    await createAsk(app, { userId: "owner", runId: null, question: "确认关卡？", context: { handler: "flow-stage" } });
    await createAsk(app, { userId: "owner", runId: null, question: "五点前确认？", context: { deadline: "2026-04-01T05:00:00+08:00" } });
    const thread = await createThread(app, { userId: "owner", channel: "lark", key: "oc_example", spaceId: "personal" });
    await addMessage(app, thread.id, "user", "接着说");
    await createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "接着选哪一项？" });
    // The model to pick for the command just typed (several models match its name).
    expect(await applyAiSpec(app, thread, "owner", { ambiguous: [{ profile: "sample", model: "m-mini" }, { profile: "sample", model: "m-max" }], rest: "", notes: [] }, "chat")).toBe("请选择要用的模型。");
    await expect.poll(() => post.mock.calls.length).toBe(6);
    await answerAsk(app, answered.id, { text: "不用", by: "owner" });
    await lapseAsk(app, lapsed.id, "已结束");
    vi.setSystemTime(new Date("2026-04-01T09:00:00+08:00"));
    await Promise.all([releaseDeferredAsks(app), releaseDeferredAsks(app)]);
    await releaseDeferredAsks(app);
    expect(post).toHaveBeenCalledTimes(8);
    expect(await state()).toEqual({ later: null, sent: "2026-04-01T01:00:00.000Z" });
  } finally {
    vi.useRealTimers();
    setLarkClient(null);
    app.db.close();
  }
});

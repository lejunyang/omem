import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AppEvent } from "../../../../src/core/app.ts";
import { cancelRun, createRun, getRun, registerHandler, runEvents, startWorker, stopWorker, updateQueuedRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { rested, testApp } from "../../../helpers.ts";

const app = await testApp();
app.config.interactiveConcurrency = 1;
const enqueue = (title: string) => createRun(app, { userId: "owner", kind: "ask", title, input: { answer: true } });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  await startWorker(app);
});
afterAll(async () => {
  stopWorker();
  vi.useRealTimers();
  await rested();
  app.db.close();
});

it("远期运行改期不注册会溢出的计时器，到期后队列照常执行", async () => {
  registerHandler("ask", async () => {});
  const due = Date.now() + 40 * 86400_000;
  const timer = vi.spyOn(globalThis, "setTimeout");
  try {
    const r = await createRun(app, { kind: "ask", userId: "owner", title: "下月复查", notBefore: new Date(due + 86400_000).toISOString() });
    await updateQueuedRun(app, r.id, { notBefore: new Date(due).toISOString() });
    expect(timer.mock.calls.filter(([, ms]) => Number(ms) > 2_147_483_647)).toEqual([]);
    vi.setSystemTime(due - 3000);
    await vi.advanceTimersByTimeAsync(2000);
    expect((await getRun(app, r.id)).status).toBe("queued");
    await vi.advanceTimersByTimeAsync(2000);
    expect((await waitForRun(app, r.id)).status).toBe("done");
  } finally { timer.mockRestore(); }
});

it("刚收到运行开始的通知就取消，不再执行处理器", async () => {
  const started: string[] = [];
  registerHandler("ask", async ctx => { started.push(ctx.run.id); });
  const stop = async (e: AppEvent) => {
    if (e.type === "run" && e.status === "running") await cancelRun(app, e.runId);
  };
  app.events.on("event", stop);
  try {
    const r = await enqueue("立即取消");
    expect((await waitForRun(app, r.id)).status).toBe("cancelled");
    expect(started).toEqual([]);
  } finally { app.events.off("event", stop); }
});

it.each(["返回", "报错"])("静默超时后处理器才%s，保留超时原因，只通知一次失败", async ending => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(go => { release = go; });
  const running = new Promise<void>(go => { started = go; });
  registerHandler("ask", async ctx => {
    if (ctx.run.title === "下一轮") return;
    started();
    await gate;
    if (ending === "报错") throw new Error("连接已断开");
    return { answer: "迟来的回答" };
  });
  const r = await enqueue("等待超时");
  const ends: string[] = [];
  const track = (e: AppEvent) => {
    if (e.type === "run" && e.runId === r.id && ["done", "cancelled", "failed"].includes(e.status)) ends.push(e.status);
  };
  app.events.on("event", track);
  try {
    await running;
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    const failed = await waitForRun(app, r.id);
    expect(failed).toMatchObject({ status: "failed", error: expect.stringContaining("没有任何进展") });
    // 下一轮要等这个人的对话空位，等它做完再查，上一轮已经收尾。
    const next = await enqueue("下一轮");
    release();
    expect((await waitForRun(app, next.id)).status).toBe("done");
    expect(await getRun(app, r.id)).toMatchObject({ status: "failed", error: failed.error, finishedAt: failed.finishedAt });
    expect((await getRun(app, r.id)).output).not.toHaveProperty("answer");
    expect(ends).toEqual(["failed"]);
    expect((await runEvents(app, r.id)).filter(e => e.type === "error")).toMatchObject([{ data: { message: failed.error } }]);
  } finally {
    release();
    app.events.off("event", track);
  }
});

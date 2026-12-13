import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { createRun, registerHandler, startWorker, stopWorker, waitForRun, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { registerChannel, sendTo } from "../../../src/kernel/channels/registry.ts";
import * as bots from "../../../src/adapters/channels/lark/bot-context.ts";

const old = __testHandlers.get("digest");
afterEach(() => {
  stopWorker();
  if (old) registerHandler("digest", old); else __testHandlers.delete("digest");
  vi.restoreAllMocks();
});
it("排队运行由地址挑实例，调度不再设置飞书机器人上下文", async () => {
  const app = testApp();
  const withBot = vi.spyOn(bots, "withBot");
  const send = vi.fn(async () => null);
  const stop = registerChannel(app, { id: "demo", provider: "demo", label: "演示", maxLength: 2000, caps: {}, send, direct: () => null, notice: false });
  registerHandler("digest", async ctx => {
    ctx.event("status", { text: "已核对项目 A" });
    await sendTo(ctx.app, { channel: "demo", chatId: "group-a", kind: "group" }, "已核对项目 A", { runId: ctx.run.id });
    return { summary: "已核对项目 A" };
  });
  try {
    const job = createRun(app, { kind: "digest", userId: "owner", title: "核对项目 A" });
    startWorker(app);
    expect(await waitForRun(app, job.id)).toMatchObject({ status: "done", output: { summary: "已核对项目 A" } });
    expect(send).toHaveBeenCalledOnce();
    expect(withBot).not.toHaveBeenCalled();
  } finally { stopWorker(); stop(); await setImmediate(); app.db.close(); }
});

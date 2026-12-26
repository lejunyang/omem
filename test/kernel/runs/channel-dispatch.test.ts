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
it("排队运行由地址挑实例；从额外机器人的事件里排进来的运行回到主机器人说话", async () => {
  const app = await testApp();
  let spokeAs = "";
  const send = vi.fn(async () => null);
  const stop = registerChannel(app, { id: "demo", provider: "demo", label: "演示", maxLength: 2000, caps: {}, send, direct: () => null, notice: false });
  registerHandler("digest", async ctx => {
    spokeAs = bots.currentBot();
    ctx.event("status", { text: "已核对项目 A" });
    await sendTo(ctx.app, { channel: "demo", chatId: "group-a", kind: "group" }, "已核对项目 A", { runId: ctx.run.id });
    return { summary: "已核对项目 A" };
  });
  try {
    // 额外机器人收到消息后排了这次运行、顺手叫醒调度：运行不能跟着它的身份走。
    const job = await bots.withBot("helper", async () => {
      const queued = await createRun(app, { kind: "digest", userId: "owner", title: "核对项目 A" });
      await startWorker(app);
      return queued;
    });
    expect(await waitForRun(app, job.id)).toMatchObject({ status: "done", output: { summary: "已核对项目 A" } });
    expect(send).toHaveBeenCalledOnce();
    expect(spokeAs).toBe("main");
  } finally { stopWorker(); stop(); await setImmediate(); app.db.close(); }
});

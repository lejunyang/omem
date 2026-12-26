import { expect, it, vi } from "vitest";
import { createRun, getRun, queueReason, registerHandler, startWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it("classes runs by whether someone waits on them: a wake-up and a 持续跟进 turn never hold up the owner's message", async () => {
  const app = await testApp();
  app.config.concurrency = 1;
  app.config.interactiveConcurrency = 1;
  const gates = new Map<string, () => void>();
  registerHandler("ask", async ctx => { if (ctx.run.input.block) await new Promise<void>(resolve => gates.set(ctx.run.id, resolve)); });
  registerHandler("ingest", async () => {});
  // Nobody waits on these: a wake-up in one conversation, a 持续跟进 signal in another.
  const wake = await createRun(app, { userId: "owner", kind: "ask", title: "唤醒", lane: "c-wake", input: { wake: true, block: true } });
  const signal = await createRun(app, { userId: "owner", kind: "ask", title: "持续跟进信号", lane: "c-situation", input: { block: true } });
  const ingest = await createRun(app, { userId: "owner", kind: "ingest", title: "新材料" });
  await startWorker(app);
  try {
    // They share the one background slot; the ingest waits behind both.
    expect((await getRun(app, wake.id)).status).toBe("running");
    expect((await getRun(app, signal.id)).status).toBe("queued");
    expect(await queueReason(app, await getRun(app, signal.id))).toMatch(/^等后台任务空位：同时最多 1 个，正在运行 1 个$/);
    expect(await queueReason(app, await getRun(app, ingest.id))).toMatch(/前面还排着 1 个/);
    // The owner's message takes the conversation slot at once.
    const owner = await createRun(app, { userId: "owner", kind: "ask", title: "本人的问题", lane: "c-owner", input: { answer: true, block: true } });
    await vi.waitUntil(() => gates.has(owner.id));
    expect((await getRun(app, owner.id)).status).toBe("running");
    // The per-person slots count answers only: a second answer of the owner's waits for the first.
    const second = await createRun(app, { userId: "owner", kind: "ask", title: "本人的第二个问题", lane: "c-owner-2", input: { answer: true } });
    await settle();
    expect((await getRun(app, second.id)).status).toBe("queued");
    expect(await queueReason(app, await getRun(app, second.id))).toMatch(/每人同时最多 1 个，正在运行 1 个/);
    gates.get(owner.id)!();
    expect((await waitForRun(app, second.id)).status).toBe("done");
    // In the background the turn a person may have been waiting on goes before the ingest.
    gates.get(wake.id)!();
    await waitForRun(app, wake.id);
    await vi.waitUntil(() => gates.has(signal.id));
    expect((await getRun(app, signal.id)).status).toBe("running");
    expect((await getRun(app, ingest.id)).status).toBe("queued");
    gates.get(signal.id)!();
    expect((await waitForRun(app, ingest.id)).status).toBe("done");
  } finally {
    for (const open of gates.values()) open();
  }
});

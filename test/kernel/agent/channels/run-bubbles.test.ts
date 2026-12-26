import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { registerChannel, clearChannels } from "../../../../src/kernel/channels/registry.ts";
import * as cot from "../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { clearChannels(); apps.splice(0).forEach(app => app.db.close()); vi.restoreAllMocks(); syncModules({ modules: { disabled: [] } }); });
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

it.each([false, true])("唤醒运行 quiet=%s：先结束气泡，再决定是否回复", async quiet => {
  const app = await testApp(); apps.push(app);
  const order: string[] = [];
  registerChannel(app, { id: "test-bubbles", provider: "fake", label: "示例", caps: {}, maxLength: 18000, notice: false, direct: () => null,
    send: async () => { order.push("reply"); return { channel: "test-bubbles", chatId: "room", messageId: "message" }; } });
  const thread = await createThread(app, { userId: "owner", channel: "test-bubbles", key: "room", spaceId: "personal" });
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "复查", input: { spec: "assistant", task: "复查部署", wake: true, threadId: thread.id, assistantScope: { userId: "owner", spaces: ["personal"] } } });
  if (quiet) await setRunOutput(app, job.id, { stayQuiet: "没有新的变化" });
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: "部署已经完成，服务恢复。", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>);
  const end = vi.spyOn(cot, "endCot").mockImplementation(async () => { order.push("bubble"); });
  const out = await __testHandlers.get("agent")!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} });
  expect(end).toHaveBeenCalledExactlyOnceWith(app, job.id, { ok: true, quiet });
  expect(order).toEqual(quiet ? ["bubble"] : ["bubble", "reply"]);
  expect(out).toMatchObject({ answer: "部署已经完成，服务恢复。", ...(quiet ? { quiet: true } : {}) });
});

it("飞书关闭时唤醒运行继续完成，不结束飞书气泡", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["lark"] } })); apps.push(app);
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "复查", input: { spec: "assistant", task: "复查部署", wake: true, assistantScope: { userId: "owner", spaces: ["personal"] } } });
  await setRunOutput(app, job.id, { stayQuiet: "没有新的变化" });
  vi.spyOn(runner, "runRole").mockResolvedValue({ text: "没有新的变化。", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>);
  const end = vi.spyOn(cot, "endCot").mockRejectedValue(new Error("不应调用飞书"));
  await expect(__testHandlers.get("agent")!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} })).resolves.toMatchObject({ quiet: true });
  expect(end).not.toHaveBeenCalled();
});

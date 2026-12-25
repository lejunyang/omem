import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import * as sessions from "../../../../src/kernel/agent/session/sessions.ts";
import * as watch from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach(app => app.db.close()); syncModules({ modules: { disabled: [] } }); });
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

async function setup(disabled = false, speaker = true) {
  const app = await testApp(await testHome({ modules: { disabled: disabled ? ["lark"] : [] } })); apps.push(app);
  const thread = await createThread(app, { userId: "owner", channel: "listen", spaceId: "personal" });
  const messageId = await addMessage(app, thread.id, "user", "稍等，正在部署", null, speaker ? { speaker: "小王" } : {});
  const message = (await threadMessages(app, thread.id)).find(m => m.id === messageId)!;
  const job = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "处理群消息", input: { conversationId: thread.id, messageIds: [message.id] } });
  const event = vi.fn();
  const signal = new AbortController().signal;
  const execute = () => __testHandlers.get("ask")!({ app, run: job, signal, event, output() {} });
  return { app, thread, message, job, signal, event, execute };
}

it("预筛经登记的飞书实现，保留参数、会话文字、运行事件和输出", async () => {
  const { app, thread, message, job, signal, event, execute } = await setup();
  const screen = vi.spyOn(watch, "prefilterBatch").mockImplementation(async (_app, _conversation, _batch, _signal, log) => {
    log?.reason("预筛：不用看（把握 0.9）"); return "不用看（把握 0.9）";
  });
  const turn = vi.spyOn(sessions, "threadTurn").mockRejectedValue(new Error("不应启动 Agent"));
  expect(await execute()).toEqual({ answer: "", quiet: true, prefiltered: "不用看（把握 0.9）" });
  expect(screen).toHaveBeenCalledExactlyOnceWith(app, thread.id, [message], signal, { ref: job.id, reason: expect.any(Function) });
  expect(event.mock.calls.filter(([type]) => type === "status").map(([, data]) => data.text)).toEqual([
    "预筛：不用看（把握 0.9）", "预筛：这一批不用看（不用看（把握 0.9））",
  ]);
  expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ role: "assistant", text: "（预筛跳过这 1 条：不用看（把握 0.9））", meta: { replyTo: [message.id], prefiltered: true } });
  expect(turn).not.toHaveBeenCalled();
});

it.each(["关闭飞书", "预筛放行", "本人消息"])("%s 时整批交给对话处理者", async mode => {
  const { execute, app, thread, message } = await setup(mode === "关闭飞书", mode !== "本人消息");
  const screen = vi.spyOn(watch, "prefilterBatch").mockResolvedValue(null);
  const turn = vi.spyOn(sessions, "threadTurn").mockResolvedValue({ text: "部署已完成。", profileId: "fake", mode: "fresh", agent: "fake" } as Awaited<ReturnType<typeof sessions.threadTurn>>);
  await expect(execute()).resolves.toMatchObject({ answer: "部署已完成。" });
  expect(turn).toHaveBeenCalledWith(expect.anything(), thread.id, [message], "owner");
  expect(screen).toHaveBeenCalledTimes(mode === "预筛放行" ? 1 : 0);
  expect((await threadMessages(app, thread.id)).some(m => m.meta.prefiltered)).toBe(false);
});

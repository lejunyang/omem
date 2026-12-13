import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";
import { createRun, __testHandlers, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { setDisabledModules } from "../../../src/kernel/modules/switch.ts";
import type { ChatAddress, SendMeta } from "../../../src/kernel/channels/contract.ts";

const apps: ReturnType<typeof testApp>[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  stops.splice(0).forEach(stop => stop());
  setDisabledModules([]);
  vi.restoreAllMocks();
  apps.splice(0).forEach(app => app.db.close());
});
function setup() {
  const app = testApp(); apps.push(app);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "项目 A 的检查已经完成。", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, model, handle };
}
it.each(["main", "helper"])("规则答案经 %s 实例回到触发消息，保留正文和运行归属", async bot => {
  const { app, handle } = setup();
  const channel = bot === "main" ? "lark" : `lark:${bot}`;
  const send = vi.fn(async (to: ChatAddress, text: string, meta: SendMeta) => ({ channel, chatId: to.chatId, messageId: "om_answer" }));
  stops.push(registerChannel(app, { id: channel, provider: "lark", label: "演示", caps: {}, maxLength: 18000, send, direct: () => null, notice: false }));
  const job = createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "核对项目 A", input: {
    spec: "assistant", assistantScope: { userId: "owner", spaces: ["personal"], readScope: ["personal"], lark: { chats: ["oc_demo"] } }, task: "核对项目 A", rule: { id: "rule-demo", name: "演示规则" }, lark: { chats: ["oc_demo"], bot },
    replyAt: { chatId: "oc_demo", messageId: "om_trigger", inThread: true },
  } });
  await expect(handle(job)).resolves.toMatchObject({ answer: "项目 A 的检查已经完成。" });
  expect(send).toHaveBeenCalledWith({ channel, chatId: "oc_demo", kind: "group", replyTo: "om_trigger", topicId: "om_trigger" }, "项目 A 的检查已经完成。", { runId: job.id });
});
it("规则的普通引用回复不打开话题", async () => {
  const { app, handle } = setup();
  const send = vi.fn(async (_to: ChatAddress, _text: string, _meta: SendMeta) => null);
  stops.push(registerChannel(app, { id: "lark", provider: "lark", label: "演示", caps: {}, maxLength: 18000, send, direct: () => null, notice: false }));
  const job = createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "核对", input: {
    spec: "assistant", assistantScope: { userId: "owner", spaces: ["personal"], readScope: ["personal"], lark: { chats: ["oc_demo"] } }, task: "核对项目 A", rule: { id: "rule-demo", name: "演示规则" },
    replyAt: { chatId: "oc_demo", messageId: "om_trigger", inThread: false },
  } });
  await handle(job);
  expect(send.mock.calls[0]?.[0]).toEqual({ channel: "lark", chatId: "oc_demo", kind: "group", replyTo: "om_trigger" });
});
it("飞书模块关闭时规则仍完成，触发消息的发送跳过", async () => {
  const { app, handle } = setup(); setDisabledModules(["lark"]);
  const job = createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "核对", input: {
    spec: "assistant", assistantScope: { userId: "owner", spaces: ["personal"], readScope: ["personal"], lark: { chats: ["oc_demo"] } }, task: "核对项目 A", rule: { id: "rule-demo", name: "演示规则" }, replyAt: { chatId: "oc_demo", messageId: "om_trigger" },
  } });
  await expect(handle(job)).resolves.toMatchObject({ answer: "项目 A 的检查已经完成。" });
});
it.each([false, true])("简报经知识库读取扩展取原文，模块关闭=%s", async disabled => {
  const { app, handle, model } = setup();
  run(app.db, "insert into lark_kb_reads(space_id,kb_id,at,read) values(?,?,?,?)", "personal", "kb-demo", new Date().toISOString(), 3);
  if (disabled) setDisabledModules(["lark"]);
  const job = createRun(app, { kind: "brief", userId: "owner", spaceId: "personal", title: "简报", input: {} });
  await handle(job);
  const text = model.mock.calls[0][1].task;
  if (disabled) expect(text).not.toContain("从飞书知识库读了");
  else expect(text).toContain("飞书知识库：上次简报以来从飞书知识库读了 3 篇");
});

it.each([true, false])("分离回复的进度经实例，原来会打开=%s", async separated => {
  const { app, handle } = setup();
  const thread = createThread(app, { userId: "owner", channel: "lark", spaceId: "personal", key: "oc_demo#omt_demo", settings: { group: true, lastMessageId: "om_trigger" } });
  const id = addMessage(app, thread.id, "user", "核对项目 A", null, { userId: "owner" });
  vi.spyOn(sessions, "threadTurn").mockResolvedValue({ text: "项目 A 的检查已经完成。", agent: "fake", profileId: "fake", mode: "fresh" });
  const close = vi.fn(async () => {});
  const progress = vi.fn(() => ({ update: async () => {}, close }));
  stops.push(registerChannel(app, { id: "lark", provider: "lark", label: "演示", caps: {}, maxLength: 18000, send: async () => null, direct: () => null, notice: false, progress }));
  const job = createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "核对", lane: thread.id,
    input: { conversationId: thread.id, messageIds: [id], separated } });
  await expect(handle(job)).resolves.toMatchObject({ answer: "项目 A 的检查已经完成。" });
  if (separated) {
    expect(progress).toHaveBeenCalledWith({ channel: "lark", chatId: "oc_demo", kind: "group", topicId: "omt_demo", replyTo: "om_trigger" }, job.id, { reply: { answersOwner: true } });
    expect(close).toHaveBeenCalledWith(true);
  } else expect(progress).not.toHaveBeenCalled();
});
it("分离回复失败时，经实例关闭进度且保留错误", async () => {
  const { app, handle } = setup();
  const thread = createThread(app, { userId: "owner", channel: "lark", spaceId: "personal", key: "oc_demo#omt_demo", settings: { group: true, lastMessageId: "om_trigger" } });
  const id = addMessage(app, thread.id, "user", "核对项目 A", null, { userId: "owner" });
  vi.spyOn(sessions, "threadTurn").mockRejectedValue(new Error("演示失败"));
  const close = vi.fn(async () => {});
  stops.push(registerChannel(app, { id: "lark", provider: "lark", label: "演示", caps: {}, maxLength: 18000, send: async () => null, direct: () => null, notice: false, progress: () => ({ update: async () => {}, close }) }));
  const job = createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "核对", lane: thread.id,
    input: { conversationId: thread.id, messageIds: [id], separated: true } });
  await expect(handle(job)).rejects.toThrow("演示失败");
  expect(close).toHaveBeenCalledWith(false);
});
it("飞书模块关闭时分离回复完成，不创建平台进度", async () => {
  const { app, handle } = setup(); setDisabledModules(["lark"]);
  const thread = createThread(app, { userId: "owner", channel: "lark", spaceId: "personal", key: "oc_demo#omt_demo", settings: { group: true, lastMessageId: "om_trigger" } });
  const id = addMessage(app, thread.id, "user", "核对项目 A", null, { userId: "owner" });
  vi.spyOn(sessions, "threadTurn").mockResolvedValue({ text: "项目 A 的检查已经完成。", agent: "fake", profileId: "fake", mode: "fresh" });
  const job = createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "核对", lane: thread.id,
    input: { conversationId: thread.id, messageIds: [id], separated: true } });
  await expect(handle(job)).resolves.toMatchObject({ answer: "项目 A 的检查已经完成。" });
  await setImmediate();
});

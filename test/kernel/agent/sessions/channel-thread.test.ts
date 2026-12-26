import { setImmediate } from "node:timers/promises";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { releaseAll, threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { othersNote } from "../../../../src/kernel/agent/session/turn-others.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { larkThread } from "../../../../src/adapters/channels/lark/channel/thread.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import * as looks from "../../../../src/kernel/agent/first-look/first-look-material.ts";
import type { Actor } from "../../../../src/kernel/agent/run/runner.ts";
import type { AcpHandle } from "../../../../src/kernel/agent/acp/types.ts";
import type { ChannelInstance } from "../../../../src/kernel/channels/contract.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const stops: (() => void)[] = [];
afterEach(async () => {
  await releaseAll(); stops.splice(0).forEach(stop => stop());
  await setImmediate();
  vi.restoreAllMocks(); syncModules({ modules: { disabled: [] } });
  apps.splice(0).forEach(app => app.db.close());
});
async function setup(disabled = false, channel = "lark") {
  const app = await testApp(await testHome({ modules: { disabled: disabled ? ["lark"] : [] } })); apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] })];
  app.config.agents.ownSandbox.mode = "off";
  const t = await createThread(app, { userId: "owner", channel, spaceId: "personal", key: "oc_demo", settings: { group: true } });
  const id = await addMessage(app, t.id, "user", "核对项目 A", null, { userId: "owner", chatId: "oc_demo", externalId: "om_now", context: "本轮的前文" });
  const messages = (await threadMessages(app, t.id)).filter(m => m.id === id);
  const job = await createRun(app, { kind: "ask", userId: "owner", spaceId: "personal", title: "核对", lane: t.id, input: { conversationId: t.id, messageIds: [id] } });
  const prompts: string[] = [];
  vi.spyOn(acp, "openAcp").mockResolvedValue({ sessionId: "fake", agent: "fake", resumed: false, system: false, alive: () => true, close() {}, discard: async () => {}, steer: async () => "unsupported", prompt: async (request) => { prompts.push(request); return { text: "已核对项目 A", agent: "fake", stopReason: "end_turn" }; } } as AcpHandle);
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "已核对项目 A", agent: "fake", stopReason: "end_turn" });
  const prep = vi.spyOn(runner, "prepareRun");
  const turn = () => threadTurn({ app, run: job, signal: new AbortController().signal, event() {}, async output(data) { await setRunOutput(app, job.id, data); } }, t.id, messages, "owner");
  const inst = (thread: NonNullable<ChannelInstance["thread"]>) => stops.push(registerChannel(app, { id: "lark", provider: "lark", label: "演示", caps: {}, maxLength: 2000, send: async () => null, direct: () => null, notice: false, thread }));
  return { app, t, messages, job, backend, prompts, prep, turn, inst };
}
it("会话的工具发送范围经实例 thread.scope，保留原范围", async () => {
  const { app, t, prep, turn, inst } = await setup();
  const thread = larkThread(app); const scope = vi.spyOn(thread, "scope"); inst(thread);
  await turn();
  expect(scope).toHaveBeenCalledWith(expect.objectContaining({ id: t.id, channel: t.channel, settings: t.settings }), "owner");
  expect(prep.mock.calls[0][1].lark).toEqual({ chats: null });
});
it("群提示经实例 thread.notes，只传本轮消息和当前 actor", async () => {
  const { app, t, messages, prompts, turn, inst } = await setup();
  await addMessage(app, t.id, "user", "上一轮同事的话", null, { asker: "小王" });
  const thread = larkThread(app); const notes = vi.spyOn(thread, "notes"); inst(thread);
  await turn();
  expect(notes).toHaveBeenCalledWith(expect.objectContaining({ id: t.id }), true, messages, { role: "assistant" });
  expect(prompts[0]).toContain("回答要结合它");
  expect(prompts[0]).not.toContain("他的文档要写成什么样");
  expect(await thread.notes(t, true, messages, { spec: {} } as Actor)).toBe("");
});
it("之前的调查经实例 thread.lookedAbout 获取本轮关联消息", async () => {
  const { app, messages, turn, inst } = await setup();
  const thread = larkThread(app); const about = vi.spyOn(thread, "lookedAbout"); inst(thread);
  const earlier = vi.spyOn(looks, "earlierLooksContext").mockResolvedValue("");
  await turn();
  expect(about).toHaveBeenCalledWith("oc_demo", messages);
  expect(earlier).toHaveBeenCalledWith(app, "oc_demo", ["om_now"], "owner");
});
it("飞书模块关闭后会话保持无群提示、无平台调查上下文的回答", async () => {
  const { prompts, turn } = await setup(true);
  await expect(turn()).resolves.toMatchObject({ text: "已核对项目 A" });
  expect(prompts[0]).not.toContain("你最后写的文字就是回复");
});
it.each(["lark", "listen", "web"].flatMap(channel => [false, true].map(disabled => ({ channel, disabled }))))("转交访客消息经 guestPolicy 限定可见空间，渠道=$channel，模块关闭=$disabled", async ({ channel, disabled }) => {
  const { app, t, job } = await setup(disabled, channel);
  await createSpace(app, { id: "project-a", name: "项目 A" });
  testLarkConfig(app).guests.spaces = ["project-a"];
  const note = await othersNote(app, job, "guest:demo", "material", { asker: "小王" });
  const hidden = note.split("对方看不到的空间：")[1];
  expect(hidden.includes("project-a")).toBe(disabled);
  expect(note).toContain("以上补充来自 小王");
  expect(t.channel).toBe(channel);
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { parseCommandChain, runCommand } from "../../../../src/loops/chat/commands.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { createThread, getThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { memberAi } from "../../../../src/kernel/agent/accounts/member-ai.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/kernel/agent/backends/availability.ts", async load => ({
  ...await load<typeof import("../../../../src/kernel/agent/backends/availability.ts")>(),
  backendAvailable: (p: { command: string }) => p.command === process.execPath,
}));

let app: Awaited<ReturnType<typeof testApp>>;
const conversationId = "c-chain";
const opus = { profile: "claude", model: "claude-opus-5-5" };
beforeEach(async () => {
  app = await testApp();
  app.config.agents.profiles = ["codex", "claude"].map(id => ({
    id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" }, idleTimeoutMs: 120000,
  }));
  app.config.agents.default = "codex";
  for (const [id, models] of [["codex", ["gpt-6.1-sol"]], ["claude", ["claude-opus-5-5"]]] as const)
    await saveProbe(app, id, { at: new Date().toISOString(), agent: id, models: [...models], efforts: ["low", "medium", "high"] });
  await createThread(app, { userId: "owner", id: conversationId, spaceId: "personal", channel: "web" });
});
afterEach(() => app.db.close());

it("会话命令必须带发送人，成员的选择保存在自己的账号下", async () => {
  const userId = "user-a";
  await createUser(app, { id: userId, name: "用户 A" });
  const thread = await createThread(app, { userId, spaceId: personalSpaceId(userId), channel: "web" });
  const text = "/agent save claude";
  // @ts-expect-error 不能根据会话猜测命令的发起人。
  await expect(runCommand(app, thread, text, { text })).rejects.toThrow(/发送人/);
  await runCommand(app, thread, text, { userId, text });
  expect((await memberAi(app, userId)).profile).toBe("claude");
  expect(app.config.agents.default).toBe("codex");
});

// A Feishu chat where /topic can open a topic: each call opens a new one.
let topics = 0;
const lark = (text: string) => {
  const opened: string[] = [];
  const chatId = "oc_chain";
  const sent = receive(app, { userId: "owner", channel: "lark", chatId, isGroup: true, text, externalMessageId: "om_req", openTopic: async () => {
    const topicId = `omt_${++topics}`;
    opened.push(topicId);
    return { topicId, messageId: `om_anchor_${topics}` };
  } });
  return sent.then(r => ({ ...r, opened, chatId }));
};
const firstUserText = async (threadId: string) => (await threadMessages(app, threadId)).filter(m => m.role === "user").at(-1)?.text;

it("/opus5.5 /topic：开新话题，话题里用这个 AI，没有问题时只回一条回执", async () => {
  const r = await lark("/opus5.5 /topic");
  expect(r.opened).toHaveLength(1);
  expect(r.thread.key).toBe(`${r.chatId}#${r.opened[0]}`);
  expect(r.runId).toBeNull();
  expect((await getThread(app, r.thread.id)).settings).toMatchObject({ ...opus, isolatedTopic: true, ownerNamedAi: true });
  expect(r.reply).toContain("已开新话题");
  expect(r.reply).toContain("你在本会话将使用 claude · claude-opus-5-5");
  expect(r.reply!.split("\n").length).toBeGreaterThanOrEqual(2);
});

it.each(["/opus5.5 /topic 帮我看下退款超时", "/topic /opus5.5 帮我看下退款超时"])("%s：新话题、用这个 AI、问题是后面那句，顺序不影响", async (text) => {
  const r = await lark(text);
  expect(r.opened).toHaveLength(1);
  expect(r.thread.key).toBe(`${r.chatId}#${r.opened[0]}`);
  expect((await getThread(app, r.thread.id)).settings).toMatchObject({ ...opus, isolatedTopic: true });
  expect(r.thread.title).toBe("帮我看下退款超时");
  expect((await getRun(app, r.runId!)).input.turnAi).toMatchObject(opus);
  expect(await firstUserText(r.thread.id)).toBe("帮我看下退款超时");
});

it("/new /opus5.5 问题：新会话，用这个 AI", async () => {
  const r = await receive(app, { userId: "owner", conversationId, text: "/new /opus5.5 退款超时怎么查" });
  expect(r.thread.id).not.toBe(conversationId);
  expect(r.started).toBe("new");
  expect((await getThread(app, conversationId)).status).toBe("archived");
  expect((await getThread(app, r.thread.id)).settings).toMatchObject(opus);
  expect((await getRun(app, r.runId!)).input.turnAi).toMatchObject(opus);
  expect(await firstUserText(r.thread.id)).toBe("退款超时怎么查");
  // The receipts go with the turn's steps, as for one command.
  expect(((await getRun(app, r.runId!)).input.commandNotes as string[]).join("\n")).toContain("已开始新会话");
});

it("/opus5.5 讲一下 /topic 命令怎么用：句子中间的 /topic 是普通文字", async () => {
  const r = await lark("/opus5.5 讲一下 /topic 命令怎么用");
  expect(r.opened).toEqual([]);
  expect((await getRun(app, r.runId!)).input.turnAi).toMatchObject(opus);
  expect(await firstUserText(r.thread.id)).toBe("讲一下 /topic 命令怎么用");
});

it("/status /topic：回结果的命令只能单独用，后面的 /topic 是它的文字，不开话题", async () => {
  const r = await lark("/status /topic");
  expect(r.opened).toEqual([]);
  expect(r.runId).toBeNull();
  expect(r.reply).toMatch(/^会话 /);
  expect((await parseCommandChain(app, "/status /topic", "owner"))!.steps).toHaveLength(1);
  // Written after a command that may be chained, it is still text, not a second command.
  const reset = await receive(app, { userId: "owner", conversationId, text: "/new /status 是什么意思？" });
  expect(await firstUserText(reset.thread.id)).toBe("/status 是什么意思？");
});

it("带路径的文字不被当成命令", async () => {
  expect(await parseCommandChain(app, "/tmp/a.txt 打不开", "owner")).toBeNull();
  expect(await parseCommandChain(app, "/new /api/x 返回 500", "owner")).toEqual({ steps: [expect.objectContaining({ name: "new", args: "/api/x 返回 500" })], task: "/api/x 返回 500" });
  expect((await parseCommandChain(app, "/model gpt-6.1-sol /tmp/a.txt", "owner"))!.steps).toEqual([expect.objectContaining({ name: "model", args: "gpt-6.1-sol /tmp/a.txt" })]);
  const r = await lark("/topic /tmp/a.txt 打不开");
  expect(r.opened).toHaveLength(1);
  expect(await firstUserText(r.thread.id)).toBe("/tmp/a.txt 打不开");
  const plain = await receive(app, { userId: "owner", conversationId, text: "/api/x 返回 500 是什么原因" });
  expect(plain.reply).toBeNull();
  expect(await firstUserText(conversationId)).toBe("/api/x 返回 500 是什么原因");
});

it("切分：设置类命令吃自己的参数，下一个命令接着生效", async () => {
  expect((await parseCommandChain(app, "/model gpt-6.1-sol effort=high /topic 看一下", "owner"))!.steps.map(s => s.kind === "ai" ? "ai" : `${s.name}:${s.args}`))
    .toEqual(["model:gpt-6.1-sol effort=high", "topic:看一下"]);
  expect((await parseCommandChain(app, "/claude opus5.5 high /new", "owner"))!.steps.map(s => s.kind === "ai" ? s.spec.ai : s.name))
    .toEqual([{ ...opus, effort: "high" }, "new"]);
});

it("中途失败就停下，回执写清哪些生效了、哪个没有，问题不交给 AI", async () => {
  const r = await receive(app, { userId: "owner", conversationId, text: "/space nowhere /new 帮我看下" });
  expect(r.runId).toBeNull();
  expect(r.thread.id).not.toBe(conversationId);
  expect(r.reply).toContain("已开始新会话");
  expect(r.reply).toContain("/space 没有生效：没有空间 nowhere");
  expect(r.reply).toContain("问题没有交给 AI");
  // A wrong AI is found before anything runs.
  const before = await getThread(app, r.thread.id);
  const wrong = await receive(app, { userId: "owner", conversationId: r.thread.id, text: "/new /claude nomodel" });
  expect(wrong.reply).toContain("这条消息里的命令都没有执行");
  expect((await getThread(app, before.id)).status).toBe("active");
  const two = await receive(app, { userId: "owner", conversationId: r.thread.id, text: "/new /topic 问题" });
  expect(two.reply).toContain("只能开一个新会话或话题");
  expect((await getThread(app, before.id)).status).toBe("active");
});

it("单独用时，没有生效的命令照旧回原来的话", async () => {
  const r = await receive(app, { userId: "owner", conversationId, text: "/space nowhere" });
  expect(r.reply).toMatch(/^没有空间 nowhere。可选：/);
  expect(r.reply).not.toContain("没有生效");
});

it("快捷命令展开后有几个命令时同样连着生效", async () => {
  app.config.commands.shortcuts = [{ name: "深查", text: "/opus5.5 /topic" }];
  const r = await lark("/深查 帮我看下退款超时");
  expect(r.opened).toHaveLength(1);
  expect((await getRun(app, r.runId!)).input.turnAi).toMatchObject(opus);
  expect(await firstUserText(r.thread.id)).toBe("帮我看下退款超时");
});

it("访客和别人的补充：连写里有一个不许用的命令，整条不执行", async () => {
  const thread = await getThread(app, conversationId);
  for (const extra of [{ asker: "访客" }, { speaker: "小林" }, { fromAsk: true }])
    expect(await runCommand(app, thread, "/space personal /opus5.5", { userId: "owner", text: "", ...extra })).toBeNull();
  expect(await runCommand(app, thread, "/space personal /topic 问题", { userId: "owner", text: "", asker: "访客" })).toBeNull();
  expect((await getThread(app, conversationId)).settings.profile).toBeUndefined();
});

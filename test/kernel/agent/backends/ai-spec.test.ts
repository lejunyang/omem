import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { parseAiSpec } from "../../../../src/kernel/agent/prompt/ai-spec.ts";
import { parseAiCommand } from "../../../../src/kernel/agent/backends/ai-command.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { createThread, getThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { createUser } from "../../../../src/core/users.ts";
import { savePeers } from "../../../../src/kernel/peers/peers.ts";
import { memberAi } from "../../../../src/kernel/agent/accounts/member-ai.ts";
import { takeSteering } from "../../../../src/loops/chat/steer.ts";
import { testApp } from "../../../helpers.ts";
import { one, run as dbRun } from "../../../../src/core/db.ts";

vi.mock("../../../../src/kernel/agent/backends/availability.ts", async load => ({
  ...await load<typeof import("../../../../src/kernel/agent/backends/availability.ts")>(),
  backendAvailable: (p: { command: string; id: string }) => p.command === process.execPath || p.command === "sample/bin/agy.cmd" || p.id === "codex@ark",
}));

let app: Awaited<ReturnType<typeof testApp>>;
const conversationId = "c-test-ai";
const send = (text: string, userId = "owner") => receive(app, { conversationId, userId, text });
const probe = (id: string, models: string[], modelNames?: Record<string, string>) => saveProbe(app, id, {
  at: new Date().toISOString(), agent: id, models, efforts: ["low", "medium", "high", "xhigh"], modelNames,
});
beforeEach(async () => {
  app = await testApp();
  app.config.agents.profiles = ["codex", "claude", "antigravity", "traex"].map(id => ({
    id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" }, idleTimeoutMs: 120000,
  }));
  app.config.agents.default = "codex";
  app.config.agents.groups.find(g => g.id === "strong")!.items = [{ profile: "codex", model: "gpt-6.2-astra", effort: "xhigh" }];
  await probe("codex", ["gpt-6.2-astra", "gpt-6-astra", "gpt-6.12-astra", "gpt-6-sol"]);
  await probe("claude", ["claude-opus-5-5"]);
  await probe("antigravity", ["gemini-4-neon"]);
  await probe("traex", ["deepseek-v4.1-flash"]);
  await createThread(app, { userId: "owner", id: conversationId, spaceId: "personal", channel: "web" });
});
afterEach(() => app.db.close());

it.each([
  ["/codex astra xhigh", "codex", "gpt-6.12-astra", "xhigh", ""],
  ["/claude opus5.5 high", "claude", "claude-opus-5-5", "high", ""],
  ["/claudeopus5.5high", "claude", "claude-opus-5-5", "high", ""],
  ["CC opus5.5 极高 查一下", "claude", "claude-opus-5-5", "xhigh", "查一下"],
  ["/traex deepseek", "traex", "deepseek-v4.1-flash", undefined, ""],
  ["/gemini neon", "antigravity", "gemini-4-neon", undefined, ""],
  ["/agy neon", "antigravity", "gemini-4-neon", undefined, ""],
  ["/强", "codex", "gpt-6.2-astra", "xhigh", ""],
  ["/strong\nwrite a summary", "codex", "gpt-6.2-astra", "xhigh", "write a summary"],
  ["/codex astra xhigh 帮我查一下", "codex", "gpt-6.12-astra", "xhigh", "帮我查一下"],
  ["/codex\nwrite a summary", "codex", undefined, undefined, "write a summary"],
])("解析 %s", async (text, profile, model, effort, rest) => {
  const r = await parseAiSpec(app, text!, { userId: "owner" });
  expect(r.rest).toBe(rest);
  expect(r.ai?.profile).toBe(profile);
  expect(r.ai?.model).toBe(model);
  expect(r.ai?.effort).toBe(effort);
});
it("链接和后面的任务不算进模型名；整串模型 id 或换了顺序的词也能当命令", async () => {
  await probe("antigravity", ["gemini-4-neon", "gemini-4-argon", "gemini-pro-orchestrator-neon", "gpt-oss-120b-medium"]);
  const task = "https://tenant.larkoffice.com/wiki/abc 补充一下这篇文档";
  for (const text of [`/agy gemini-4-neon ${task}`, `/agy gemini neon 4 ${task}`, `/gemini-4-neon ${task}`, `/gemini-neon-4 ${task}`, `/neon4 ${task}`, `/4neon ${task}`, `/neon 4 ${task}`, `/agy neon4 ${task}`]) {
    expect(await parseAiCommand(app, text, "owner")).toMatchObject({ spec: { ai: { profile: "antigravity", model: "gemini-4-neon" }, rest: task } });
  }
  // neon alone matches two models: ask which, keeping the task.
  expect(await parseAiCommand(app, `/agy neon ${task}`, "owner")).toMatchObject({ spec: { rest: task, ambiguous: [{ model: "gemini-4-neon" }, { model: "gemini-pro-orchestrator-neon" }] } });
  expect(await parseAiCommand(app, `/neon ${task}`, "owner")).toMatchObject({ spec: { rest: task, ambiguous: expect.any(Array) } });
  expect(await parseAiCommand(app, "/agy gemini-4-neon high https://tenant.larkoffice.com/x", "owner")).toMatchObject({ spec: { ai: { model: "gemini-4-neon", effort: "high" }, rest: "https://tenant.larkoffice.com/x" } });
  // A model whose name ends like an effort is that model.
  expect((await parseAiSpec(app, "/agy gpt-oss-120b-medium", { userId: "owner" })).ai).toEqual({ profile: "antigravity", model: "gpt-oss-120b-medium" });
  // A mistyped model before a link is reported; English words that name no model too (the task goes on the next line).
  expect((await parseAiSpec(app, `/agy neonn ${task}`, { userId: "owner" })).unknown).toContain("找不到模型 neonn。");
  expect((await parseAiSpec(app, "/claude write a short summary", { userId: "owner" })).unknown).toContain("找不到模型 write a short summary");
  expect(await parseAiSpec(app, "/claude opus fix the parser", { userId: "owner" })).toMatchObject({ ai: { model: "claude-opus-5-5" }, rest: "fix the parser" });
});
it("命令冲突保留含字母 s 的后端和模型名，跳过有空白的名称", async () => {
  const { commandConflicts } = await import("../../../../src/kernel/agent/prompt/ai-spec.ts");
  const [first, second, third, fourth] = app.config.agents.profiles;
  first.name = second.name = "assist";
  third.name = fourth.name = "team tool";
  for (const p of [first, second]) await probe(p.id, ["sample-fast", "demo model"]);
  const conflicts = await commandConflicts(app, "owner");
  expect(conflicts).toEqual(expect.arrayContaining([
    expect.objectContaining({ word: "assist", kind: "backend" }),
    expect.objectContaining({ word: "sample-fast", kind: "model" }),
  ]));
  expect(conflicts.some(c => /\s/.test(c.word))).toBe(false);
});

it("匹配方式可调：只写模型名的宽严、拼写纠正；几个后端同名时按本人选的", async () => {
  await probe("antigravity", ["gemini-4-neon", "gemini-pro-orchestrator-g1-pro"]);
  const pick = async (text: string) => (await parseAiCommand(app, text, "owner") as { spec: { ai?: { profile: string; model?: string } } } | null)?.spec.ai ?? null;
  // A word of one or two letters says too little by itself.
  expect(await pick("/g1")).toBeNull();
  expect(await pick("/agy g1")).toEqual({ profile: "antigravity", model: "gemini-pro-orchestrator-g1-pro" });
  const match = app.config.commands.match;
  match.bareModel = "exact";
  expect(await pick("/neon4")).toBeNull();
  expect(await pick("/gemini-4-neon")).toEqual({ profile: "antigravity", model: "gemini-4-neon" });
  match.bareModel = "words";
  expect(await pick("/neon4")).toEqual({ profile: "antigravity", model: "gemini-4-neon" });
  expect(await pick("/opus")).toBeNull();
  match.bareModel = "off";
  expect(await pick("/gemini-4-neon")).toBeNull();
  match.bareModel = "prefix";
  match.typo = false;
  expect((await parseAiSpec(app, "/claudf opus5.5", { userId: "owner" })).ai).toBeUndefined();
  match.typo = true;

  // Gemini CLI also answers to "gemini", and has the same model.
  app.config.agents.profiles.push({ ...app.config.agents.profiles[0], id: "gemini" });
  await probe("gemini", ["gemini-4-neon"]);
  const { commandConflicts } = await import("../../../../src/kernel/agent/prompt/ai-spec.ts");
  expect(await commandConflicts(app, "owner")).toEqual(expect.arrayContaining([
    expect.objectContaining({ word: "gemini", kind: "backend", current: "antigravity" }),
    expect.objectContaining({ word: "gemini-4-neon", kind: "model" }),
  ]));
  const modelNow = (await commandConflicts(app, "owner")).find(c => c.word === "gemini-4-neon")!.current;
  const other = modelNow === "gemini" ? "antigravity" : "gemini";
  app.config.commands.prefer = { gemini: "gemini", "gemini-4-neon": other };
  expect((await parseAiSpec(app, "/gemini", { userId: "owner" })).ai?.profile).toBe("gemini");
  expect(await pick("/gemini-4-neon")).toEqual({ profile: other, model: "gemini-4-neon" });
  expect((await commandConflicts(app, "owner")).find(c => c.word === "gemini")).toMatchObject({ current: "gemini", preferred: "gemini" });
  expect((await parseAiSpec(app, "/agy", { userId: "owner" })).ai?.profile).toBe("antigravity");
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const res = await server.inject({ method: "PUT", url: "/api/settings", payload: { commands: { ...app.config.commands, prefer: { gemini: "missing" } } } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("missing");
  } finally { await server.close(); }
}, 60000);
it("我的命令：/名字 换成代表的内容再执行，访客不展开；保存时名字不能和已有命令重复", async () => {
  await probe("antigravity", ["gemini-4-neon", "gemini-pro-orchestrator-neon"]);
  app.config.commands.shortcuts = [{ name: "neon", text: "/agy gemini-4-neon high" }, { name: "日报", text: "把今天的进展整理成日报" }];
  const r = await send("/neon 补充一下这篇文档");
  expect((await getRun(app, r.runId!)).input.turnAi).toEqual({ profile: "antigravity", model: "gemini-4-neon", effort: "high" });
  expect((await getRun(app, r.runId!)).title).toBe("补充一下这篇文档");
  const daily = await send("/日报只写重点");
  expect((await getRun(app, daily.runId!)).title).toContain("把今天的进展整理成日报 只写重点");
  const guest = await receive(app, { userId: "owner", conversationId, asker: "访客", text: "/neon 你好" });
  expect((await getRun(app, guest.runId!)).input.turnAi).toBeUndefined();
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const save = (name: string) => server.inject({ method: "PUT", url: "/api/settings", payload: { commands: { shortcuts: [{ name, text: "/agy" }] } } });
    for (const [name, conflict] of [["help", "命令 /help"], ["agy", "后端 antigravity"], ["强", "组 strong"]]) {
      const res = await save(name);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(conflict);
    }
    expect((await save("写作")).statusCode).toBe(200);
    const list = (await server.inject({ method: "GET", url: "/api/commands" })).json() as { builtin: { commands: { name: string }[] }[]; shortcuts: { name: string }[]; backends: { id: string; names: string[] }[] };
    expect(list.shortcuts.map(s => s.name)).toEqual(["写作"]);
    expect(list.builtin.flatMap(g => g.commands.map(c => c.name))).toEqual(expect.arrayContaining(["new", "model", "跟进"]));
    expect(list.backends.find(b => b.id === "antigravity")?.names).toContain("agy");
  } finally { await server.close(); }
}, 60000);
it("告知最新版本、唯一拼写修正和未知模型；陌生命令保留全文", async () => {
  expect((await parseAiSpec(app, "codex astra", { userId: "owner" })).notes.join()).toContain("gpt-6.12-astra（最新的）");
  expect((await parseAiSpec(app, "/claudf opus5.5", { userId: "owner" })).notes).toContain("按 /claude 理解");
  expect((await parseAiSpec(app, "/claudee opus5.5", { userId: "owner" })).notes).toContain("按 /claude 理解");
  expect(await parseAiSpec(app, "/strange command", { userId: "owner" })).toEqual({ notes: [], rest: "/strange command" });
  expect((await parseAiSpec(app, "/cc missing", { userId: "owner" })).unknown).toContain("claude-opus-5-5");
  expect((await parseAiSpec(app, "/强", { userId: "owner" })).group).toBe("strong");
});
it("按 key 名、编号和接入点显示名选模型；不同型号请人选择", async () => {
  app.config.ai.providers.push({ id: "ark", name: "方舟", kind: "openai-compatible", baseUrl: "https://example.test", backends: ["codex"], models: ["ep-a", "ep-b"] });
  await probe("codex@ark", ["ep-a", "ep-b"], { "ep-a": "Seed-Fast", "ep-b": "Seed-Pro" });
  for (const text of ["/codex 方舟 seed high", "/codex@ark seed", "/codex seed ark"]) {
    expect((await parseAiSpec(app, text, { userId: "owner" })).ambiguous?.map(p => [p.profile, p.model])).toEqual([["codex@ark", "ep-a"], ["codex@ark", "ep-b"]]);
  }
  expect((await parseAiSpec(app, "/codex fast", { userId: "owner" })).ai).toEqual({ profile: "codex@ark", model: "ep-a" });
  await send("/codex 方舟 seed high 帮我查一下");
  const [q] = await listAsks(app, { conversationId });
  await expect(answerAsk(app, q.id, { choice: 1, by: "another" })).rejects.toThrow("发起人");
  await answerAsk(app, q.id, { choice: 1, by: "owner" });
  const run = (await one<{ input: string; title: string }>(app.db, "select input,title from runs where lane=?", conversationId))!;
  expect(JSON.parse(run.input).turnAi).toEqual({ profile: "codex@ark", model: "ep-b", effort: "high" });
  expect(run.title).toBe("帮我查一下");
});
it("单轮命令和相邻消息独立排队，也不被进行中的一轮拿走", async () => {
  const first = await send("前一件事");
  const second = await send("/claude opus5.5 high 帮我查一下");
  expect(second.runId).not.toBe(first.runId);
  expect(second.started).toBeNull();
  expect((await getRun(app, second.runId!)).input.turnAi).toEqual({ profile: "claude", model: "claude-opus-5-5", effort: "high" });
  await dbRun(app.db, "update runs set status='running' where id=?", first.runId);
  expect(await takeSteering(app, first.runId!)).toBeNull();
  const third = await send("下一件事");
  expect(third.runId).not.toBe(second.runId);
  expect((await getRun(app, third.runId!)).input.turnAi).toBeUndefined();
  // The AI named with the question stays for the later turns of this conversation.
  expect((await getThread(app, conversationId)).settings).toMatchObject({ profile: "claude", model: "claude-opus-5-5", effort: "high", ownerNamedAi: true });
});
it("只写模型名也能选：/opus、/deepseek，限于命令本身", async () => {
  expect(await parseAiCommand(app, "/opus", "owner")).toMatchObject({ spec: { ai: { profile: "claude", model: "claude-opus-5-5" } } });
  expect(await parseAiCommand(app, "/opus5.5 high 查一下", "owner")).toMatchObject({ spec: { ai: { profile: "claude", model: "claude-opus-5-5", effort: "high" }, rest: "查一下" } });
  expect(await parseAiCommand(app, "/deepseek", "owner")).toMatchObject({ spec: { ai: { profile: "traex", model: "deepseek-v4.1-flash" } } });
  expect(await parseAiCommand(app, "/strange command", "owner")).toBeNull();
  expect((await parseAiSpec(app, "deep dive into the login page", { userId: "owner" })).ai).toBeUndefined();
  const r = await send("/opus");
  expect(r.reply).toContain("你在本会话将使用 claude · claude-opus-5-5");
  expect((await getThread(app, conversationId)).settings).toMatchObject({ profile: "claude", model: "claude-opus-5-5" });
});
it("本人点名、成员点名及默认值保存分别校验", async () => {
  const room = { channel: "lark", chatId: "demo", isGroup: true };
  const group = (text: string, userId = "owner") => receive(app, { ...room, text, userId });
  await createUser(app, { id: "member", name: "成员" });
  app.config.agents.policy.deny = ["backend:claude"];
  const named = await group("/claude opus5.5 high");
  expect(named.thread.settings.ownerNamedAi).toBe(true);
  expect((await group("/ai save claude opus5.5")).reply).toContain("不用 backend:claude");
  expect((await group("/model save claude-opus-5-5")).reply).toContain("不用 backend:claude");
  expect((await group("/claude opus5.5", "member")).reply).toContain("不用 backend:claude");
  await group("/codex save astra xhigh", "member");
  expect(await memberAi(app, "member")).toMatchObject({ profile: "codex", model: "gpt-6.12-astra", effort: "xhigh" });
  expect((await getThread(app, named.thread.id)).settings.profile).toBe("claude");
  const cleared = await group("/ai off");
  expect(cleared.thread.settings.ownerNamedAi).toBeUndefined();
  expect(cleared.thread.settings.profile).toBeUndefined();
  await group("/agent claude");
  expect((await updateThread(app, named.thread.id, { settings: { profile: "codex" } })).settings.ownerNamedAi).toBeUndefined();
});
// A member's own-account rule only blocks where their runs can be isolated (Linux sandbox); elsewhere
// the run borrows the owner's login (agents/accounts.ts accountBlocked), so the block is not observable.
it.skipIf(process.platform === "win32")("组名和后端名同样检查成员账号", async () => {
  await createUser(app, { id: "member", name: "成员" });
  app.config.agents.accounts.codex = "own";
  for (const text of ["/codex", "/强"]) {
    const pick = await parseAiSpec(app, text, { userId: "member" });
    expect(pick.ai).toBeUndefined();
    expect(pick.unknown).toBeTruthy();
  }
  app.config.agents.groups.find(g => g.id === "strong")!.items.push({ profile: "claude" });
  expect((await parseAiSpec(app, "/强", { userId: "member" })).ai?.profile).toBe("claude");
});
it("访客和材料不能替本人点名；话题只修改新话题", async () => {
  const guest = await receive(app, { userId: "owner", conversationId, asker: "访客", text: "/claude opus5.5" });
  expect(guest.thread.settings.profile).toBeUndefined();
  expect((await getRun(app, guest.runId!)).input.turnAi).toBeUndefined();
  const r = await receive(app, { userId: "owner", channel: "lark", chatId: "chat", text: "/topic codex astra xhigh 任务描述", openTopic: async () => ({ topicId: "topic", messageId: "msg" }) });
  expect(r.thread.settings).toMatchObject({ isolatedTopic: true, ownerNamedAi: true, profile: "codex", model: "gpt-6.12-astra", effort: "xhigh" });
  expect((await getRun(app, r.runId!)).title).toBe("任务描述");
  expect((await send("/help")).reply).not.toContain("/todo");
  expect((await send("/help all")).reply).toContain("/todo");
});

it("保存校验覆盖省略的模型和强度，实际保存的组合与校验一致", async () => {
  app.config.agents.profiles.find(p => p.id === "codex")!.model = "blocked";
  app.config.agents.roleModels.assistant = { codex: { model: "allowed", effort: "high" } };
  app.config.agents.policy.deny = ["ai:codex · blocked", "ai:codex · new · high"];
  expect((await send("/ai save codex")).reply).toContain("已保存");
  expect(app.config.agents.roleModels.assistant.codex).toEqual({ model: "allowed", effort: "high" });
  expect((await send("/model save new")).reply).toContain("不用 ai:codex · new · high");
  expect(app.config.agents.roleModels.assistant.codex.model).toBe("allowed");
});

it("自定义编号按启动命令文件名、目录程序和中文别名解析；不可用时返回安装说明", async () => {
  const p = app.config.agents.profiles.find(p => p.id === "antigravity")!;
  Object.assign(p, { id: "antigravity-acp", name: "写作后端", command: "sample/bin/agy.cmd", aliases: ["谷歌"] });
  for (const token of ["agy", "antigravity", "gemini", "谷歌", "写作后端"]) {
    expect((await parseAiSpec(app, "/" + token, { userId: "owner" })).ai?.profile).toBe(p.id);
  }
  p.command = "unavailable";
  p.source = "antigravity";
  const result = await send("/谷歌");
  expect(result.reply).toMatch(/没装或现在不可用.*agy acp --login/);
  expect(result.runId).toBeFalsy();
});

it("本机和设备同用 Claude 时给出其他入口，并可按设备名限定", async () => {
  const p = app.config.agents.profiles.find(p => p.id === "claude")!;
  app.config.agents.profiles.push({ ...p, id: "remote-writer", peer: { id: "device-a", agent: "claude" } });
  savePeers(app, [{ id: "device-a", url: "https://example.test", addedAt: "2026-01-01", token: "", back: { token: "", since: "2026-01-01", name: "设备甲" } }]);
  expect(await parseAiSpec(app, "/claude", { userId: "owner" })).toMatchObject({ ai: { profile: "claude" }, notes: [expect.stringContaining("/claude 设备甲")] });
  // The CLI fallback of the same program is not offered as another choice, and can still be named.
  app.config.agents.profiles.push({ ...p, id: "claude-cli", transport: "claude-cli", source: "claude" });
  expect((await parseAiSpec(app, "/claude", { userId: "owner" })).notes.join()).not.toContain("claude-cli");
  expect((await parseAiSpec(app, "/claude-cli", { userId: "owner" })).ai?.profile).toBe("claude-cli");
  for (const word of ["设备甲", "device-a"]) expect((await parseAiSpec(app, "/claude " + word, { userId: "owner" })).ai?.profile).toBe("remote-writer");
  // It runs through this machine's own runtime: that program's name is not a name for it.
  const { automaticNames } = await import("../../../../src/kernel/agent/backends/backend-names.ts");
  expect(automaticNames(app.config.agents.profiles.find(p => p.id === "remote-writer")!, "设备甲")).not.toContain("node");
});

it("设置保存别名和组名时检查命令、组与其他后端，拒绝后仍保留上次配置", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const setAlias = (alias: string) => server.inject({ method: "PUT", url: "/api/settings", payload: { agents: {
      profiles: app.config.agents.profiles.map(p => p.id === "antigravity" ? { ...p, aliases: [alias] } : p) } } });
    expect((await setAlias("谷歌")).statusCode).toBe(200);
    for (const [name, conflict] of [["help", "命令 /help"], ["强", "组 strong"], ["CC", "后端 claude"]]) {
      const res = await setAlias(name);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(conflict);
    }
    for (const name of ["谷歌", "agy", "help"]) {
      const res = await server.inject({ method: "PUT", url: "/api/ai/groups",
        payload: [...app.config.agents.groups, { id: "new-group", name, items: [] }] });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain("重名");
    }
    expect((await parseAiSpec(app, "/谷歌", { userId: "owner" })).ai?.profile).toBe("antigravity");
    // The settings page names backends in rules by these, and shows the words each answers to by itself.
    const { backends } = (await server.inject({ method: "GET", url: "/api/ai/policy" })).json() as { backends: { id: string; program: string; names: string[] }[] };
    expect(backends.find(b => b.id === "antigravity")).toMatchObject({ program: "antigravity", names: expect.arrayContaining(["agy", "gemini"]) });
    expect(backends.find(b => b.id === "claude-cli")?.program).toBe("claude");
  } finally { await server.close(); }
}, 60000);

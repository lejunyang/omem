import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { prepareRun, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startAgentWork, refreshWork } from "../../../../src/context/work/agent-work.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { saveAgentSpec, saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createRun, getRun, runEvents, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { run, one } from "../../../../src/core/db.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";

const app = await testApp();
const log = join(app.home, "calls.jsonl");
const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
  args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "aware", FAKE_TOOL_LOG: log } });
app.config.agents.profiles = [profile];
app.config.agents.default = profile.id;
app.config.agents.fallback = [{ profile: profile.id }];
const spaceId = (await createSpace(app, { id: "team", name: "项目" })).id;
const server = await startServer(app, { port: 0, quiet: true });
const calls = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
afterAll(async () => { await server.close(); app.db.close(); });

it("offers skill and agent discovery to a contributor without management rights", async () => {
  const userId = (await createUser(app, { id: "contributor", name: "贡献者" })).id;
  await addMember(app, spaceId, userId, "contributor");
  const skill = "review-notes";
  await saveSkill(app, { name: skill, description: "核对笔记", body: "逐条核对材料。", status: "active" }, "user");
  const prepared = await prepareRun(app, { actor: { role: "assistant" }, userId, spaceId, spaces: [spaceId], runId: null, profile });
  try {
    for (const name of ["list_skills", "read_skill", "list_agents", "list_ai_backends"]) expect(prepared.tools).toContain(name);
    for (const name of ["save_skill", "save_agent"]) expect(prepared.tools).not.toContain(name);
    expect(prepared.system).toContain(skill);
    // A run's own list: at hand from the start in Claude Code, and the index of the rest where that shows it whole.
    const listed = async (agent: string): Promise<{ name: string; description: string; inputSchema: { properties: { tool: { description: string } } }; _meta?: object }[]> => (await server.inject({ method: "POST", url: "/mcp",
      headers: { authorization: "Bearer " + prepared.token, accept: "application/json, text/event-stream", "user-agent": agent }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } })).json().result.tools;
    const claude = await listed("claude-code/2.1.312 (sdk-ts)"), index = (l: typeof claude) => l.find(t => t.name === "omem_call")!, whole = index(await listed("codex-mcp-client/1"));
    expect(claude.filter(t => !t._meta)).toEqual([]);
    expect(whole.description.length).toBeGreaterThan(2048);
    expect(claude.filter(t => t.description.length > 2048)).toEqual([]);
    expect(index(claude).inputSchema.properties.tool.description.split("\n\n").slice(1)).toEqual(whole.description.split("\n\n").slice(1));
    const ctx = (await toolContextForToken(app, prepared.token))!;
    expect(await callTool(ctx, "read_skill", { name: skill })).toMatchObject({ isError: false, text: expect.stringContaining("逐条核对材料") });
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'agents.view','global','','deny','0','owner')", userId);
    expect(await callTool(ctx, "read_skill", { name: skill })).toMatchObject({ isError: true, deniedCapability: "agents.view" });

    // The same live restriction applies to the skill index when a rule already works for this member.
    const runId = (await createRun(app, { kind: "agent", title: "核对材料", userId: "owner", spaceId })).id;
    await assignRun(app, runId, userId, true);
    try {
      const assigned = await prepareRun(app, { actor: { role: "assistant" }, spaceId, runId, profile });
      try {
        expect(assigned.system).not.toContain(skill);
        expect(assigned.skillSuggest).toBeNull();
        const toolCtx = (await toolContextForToken(app, assigned.token))!;
        expect(await callTool(toolCtx, "read_skill", { name: skill })).toMatchObject({ isError: true, deniedCapability: "agents.view" });
      } finally { await revokeToolToken(assigned.token); }
    } finally { releaseAssignment(runId); }
  } finally { await revokeToolToken(prepared.token); }
});

it("applies the observer's permissions across personal HTTP, MCP and an ACP assistant", async () => {
  const userId = (await createUser(app, { id: "reader", name: "观察者", role: "observer" })).id;
  await addMember(app, spaceId, userId, "reader");
  const headers = { authorization: "Bearer " + await createApiToken(app, userId), "x-omem-spaces": spaceId };
  const mcp = async (method: string, params: object) => (await server.inject({ method: "POST", url: "/mcp",
    headers: { ...headers, accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method, params } })).json().result;
  const directory = (await server.inject({ url: "/api/tools", headers })).json().tools;
  const mcpNames = (await mcp("tools/list", {})).tools.map((t: {name: string}) => t.name);
  expect(mcpNames).toEqual(directory.map((t: {name: string}) => t.name));
  expect(directory.some((t: object) => "_meta" in t)).toBe(false);
  expect(mcpNames).toContain("list_sources");
  expect(mcpNames).not.toContain("save_note");
  const actions = [{ name: "list_sources", args: { space: spaceId }, denied: false },
    { name: "save_note", args: { space: spaceId, text: "项目材料" }, denied: true }];
  for (const { name, args, denied } of actions) {
    expect((await server.inject({ method: "POST", url: "/api/tools/" + name, headers, payload: args })).json().isError).toBe(denied);
    expect((await mcp("tools/call", { name, arguments: args })).isError).toBe(denied);
  }
  const runId = (await createRun(app, { kind: "ask", title: "查项目材料", userId, spaceId })).id;
  await runRole(app, { role: "assistant", runId, spaceId, spaces: [spaceId], profileId: profile.id,
    task: actions.map(a => "@call " + a.name + " " + JSON.stringify(a.args)).join("\n") });
  expect(calls()).toEqual(actions.map(a => expect.objectContaining({ name: a.name, isError: a.denied })));
  expect(calls().at(-1).text).toContain("请勿重试");
  expect(await runEvents(app, runId)).toContainEqual(expect.objectContaining({
    type: "tool-call", data: expect.objectContaining({ phase: "end", deniedCapability: "sources.edit", ok: false }),
  }));
}, 60000);

it("records the missing capability when an existing run loses write access", async () => {
  const userId = (await createUser(app, { id: "former-editor", name: "项目编辑" })).id;
  await addMember(app, spaceId, userId, "contributor");
  const runId = (await createRun(app, { kind: "ask", title: "记笔记", spaceId, userId })).id;
  const token = issueToolToken({ actor: "agent", runId, spaceId, userId, spaces: [spaceId], tools: new Set(["save_note"]) });
  try {
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'sources.edit','space',?,'deny','0','owner')", userId, spaceId);
    const r = await server.inject({ method: "POST", url: "/api/tools/save_note", headers: { authorization: "Bearer " + token }, payload: { text: "材料" } });
    expect(r.json()).toMatchObject({ isError: true, deniedCapability: "sources.edit", text: expect.stringContaining("请勿重试") });
    expect(await runEvents(app, runId)).toContainEqual(expect.objectContaining({
      type: "tool-call", data: expect.objectContaining({ deniedCapability: "sources.edit", phase: "end" }),
    }));
  } finally { await revokeToolToken(token); }
});

it("checks the work owner before moving a topic and queues specialists with the current caller scope", async () => {
  const userId = (await createUser(app, { id: "worker", name: "成员" })).id;
  await addMember(app, spaceId, userId, "contributor");
  const agent = "specialist";
  saveAgentSpec(app, { name: agent, status: "active", description: "整理材料", prompt: "整理材料" }, "user");
  const start = async (userId: string) => {
    const root = await createThread(app, { spaceId, channel: "web", userId });
    const ask = await createRun(app, { kind: "ask", spaceId, userId, title: "原任务", input: { conversationId: root.id } });
    return startAgentWork(app, { askRunId: ask.id, rootConversationId: root.id, spaceId, title: "原任务", agent,
      task: "第一轮", startMessage: "开始", assistantScope: { spaces: null, userId, denyTools: [], lark: { chats: [] } } });
  };
  const original = await start("owner");
  const mine = await start(userId);
  const queued = await createRun(app, { userId: "owner", kind: "ask", spaceId, title: "待协调", lane: original.work.workConversationId });
  const root = await createThread(app, { spaceId, channel: "web", userId });
  const runId = (await createRun(app, { kind: "ask", title: "续办", userId, spaceId, input: { conversationId: root.id } })).id;
  const before = await refreshWork(app, original.work.askRunId);
  await runRole(app, { role: "assistant", runId, spaceId, spaces: [spaceId], profileId: profile.id,
    task: [original, mine].map(({ work }) => "@call run_agent " + JSON.stringify({ work_id: work.askRunId, name: agent, task: "继续整理" })).join("\n") });
  expect(calls().slice(-2)).toMatchObject([{ name: "run_agent", isError: true, text: expect.stringContaining("只能续办") },
    { name: "run_agent", isError: false }]);
  expect(await refreshWork(app, original.work.askRunId)).toEqual(before);
  expect((await getRun(app, original.runId)).status).toBe("queued");
  expect((await getRun(app, queued.id)).status).toBe("queued");
  const next = (await refreshWork(app, mine.work.askRunId))!.rounds.at(-1)!.runId;
  expect(next).not.toBe(mine.runId);
  expect(await runUser(app, next)).toBe(userId);
  expect((await getRun(app, next)).input.assistantScope).toMatchObject({ spaces: [spaceId], readScope: [spaceId], userId });
}, 60000);

it("成员在飞书里的一轮和它交办出去的助手任务交付手段一致：能把文件发回这个会话，能用他自己的飞书登录写", async () => {
  const userId = (await createUser(app, { id: "deliverer", name: "小王" })).id;
  await addMember(app, spaceId, userId, "contributor");
  const t = await createThread(app, { userId: "owner", channel: "web", spaceId });
  const parent = (await createRun(app, { kind: "ask", title: "导出表格", spaceId, userId, input: { conversationId: t.id } })).id;
  const prepared = await prepareRun(app, { actor: { role: "assistant" }, userId, spaceId, spaces: [spaceId], runId: parent, profile, lark: { chats: ["oc_example"] }, scene: { chat: true } });
  try {
    for (const name of ["lark_send_file", "lark_write"]) expect(prepared.tools).toContain(name);
    const ctx = (await toolContextForToken(app, prepared.token))!;
    // His own login only: without a Feishu connection the tool tells him to connect, it does not fall back to the owner's.
    setLarkCliForTests(async (args) => { if (args.at(-1) === "--help") return "Risk: write"; throw new Error(`没有登录却调了飞书：${args.join(" ")}`); });
    const write = await callTool(ctx, "lark_write", { command: ["sheets", "+create", "--title", "示例"], summary: "新建表格" });
    expect(write.isError).toBe(true);
    expect(write.text).toContain("飞书");
    expect(write.text).not.toContain("没有这个工具");
    setLarkCliForTests(null);
    const handed = await callTool(ctx, "run_agent", { name: "assistant", task: "导出表格并发回这个会话" });
    expect(handed.isError, handed.text).toBe(false);
    const child = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where parent_id = ?", parent))!.id);
    const scope = child.input.assistantScope as { spaces: string[] | null; readScope?: string[]; denyTools: string[]; userId: string; lark: { chats: string[] } };
    expect(scope.userId).toBe(userId);
    expect(scope.lark.chats).toEqual(["oc_example"]);
    for (const name of ["lark_send_file", "lark_write"]) expect(scope.denyTools).not.toContain(name);
    const sub = await prepareRun(app, { actor: { role: "assistant" }, spaceId, runId: child.id, profile, scene: { kind: "agent", chat: false }, ...scope });
    try {
      for (const name of ["lark_send_file", "lark_write"]) expect(sub.tools).toContain(name);
      // It is told to send what it made itself: the turn that handed it out cannot see its /tmp.
      expect(sub.system).toContain("交办你的那一轮看不到你的 `/tmp`");
      expect(prepared.system).not.toContain("交办你的那一轮看不到你的 `/tmp`");
    } finally { await revokeToolToken(sub.token); }
  } finally { await revokeToolToken(prepared.token); }
});

it("tells a member who only reads the space to keep what is about him in his own space", async () => {
  const userId = (await createUser(app, { id: "teammate", name: "小王" })).id;
  await addMember(app, spaceId, userId, "reader");
  const prepared = await prepareRun(app, { actor: { role: "assistant" }, userId, spaceId, runId: null, profile, scene: { chat: true } });
  try {
    expect(prepared.system).toContain("小王 在当前空间只能读");
    expect(prepared.system).toContain("个人空间 personal-teammate");
    expect(prepared.system).not.toContain("只写进当前空间");
    const ctx = (await toolContextForToken(app, prepared.token))!;
    const refused = await callTool(ctx, "remember", { kind: "preference", subject: "小王的回复位置", content: "小王要求在他提问的话题里回复。", space: spaceId });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("个人空间 personal-teammate") });
  } finally { await revokeToolToken(prepared.token); }
});

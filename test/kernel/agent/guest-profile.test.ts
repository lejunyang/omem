import { expect, it } from "vitest";
import { setLarkBotClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, revokeToolToken } from "../../../src/agents/tools.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { createUser } from "../../../src/core/users.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credential-registry.ts";
import { requireGuestSpec, saveAgentSpec, saveRaw, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { toolContextForToken } from "../../../src/kernel/tools/tokens.ts";
import { testApp } from "../../helpers.ts";

const profile = { name: "help-desk", description: "答疑助手", prompt: "查资料答疑。", tools: ["search"], guest: {} };

it("checks guest settings on structured and raw saves, including tool groups and aliases", async () => {
  const app = await testApp();
  try {
    expect(saveAgentSpec(app, profile, "user").guest).toEqual({ notice: "", noticeEvery: "chat", commands: ["help", "stop"], perDay: 30, perChatDay: 200, minutes: 10 });
    const lookup = { task: "查配额", ai: { use: ["ai:codex · mini · low"], strict: true } };
    expect(saveAgentSpec(app, { ...profile, guest: { minutes: 5, lookup } }, "user").guest).toMatchObject({ minutes: 5, lookup: { ...lookup, skills: [], minutes: 3 } });
    expect(() => saveAgentSpec(app, { ...profile, guest: { lookup: { task: " " } } }, "user")).toThrow(/要写 task/);
    expect(() => saveAgentSpec(app, { ...profile, guest: { lookup: { ...lookup, ai: { use: ["没有的组"] } } } }, "user")).toThrow("没有的组");
    expect(() => saveAgentSpec(app, { ...profile, guest: { minutes: 1 } }, "user")).toThrow();
    // 留空不动，写 null 才去掉访客配置。
    expect(saveAgentSpec(app, { name: profile.name, description: "改了说明" }, "user").guest).toBeDefined();
    expect(saveAgentSpec(app, { name: profile.name, guest: null }, "user").guest).toBeUndefined();
    expect(saveAgentSpec(app, profile, "user").guest).toBeDefined();
    expect(() => saveAgentSpec(app, { ...profile, fullAccess: true }, "user")).toThrow(/fullAccess/);
    expect(() => saveAgentSpec(app, { ...profile, tools: [] }, "user")).toThrow(/tools/);
    expect(() => saveAgentSpec(app, { ...profile, guest: { commands: ["help", "as"] } }, "user")).toThrow(/\/as/);
    for (const tool of ["run_agent", "ask_agent", "dispatch_work", "browser_replay", "borrow_browser_profile", "web_read",
      "delegate_code", "remember", "write_page", "save_skill", "lark_send",
      "lark_read", "lark_doc_fetch", "wait_answer", "act_as", "flow_start", "save_rule", "plugin_put"]) {
      expect(() => saveAgentSpec(app, { name: profile.name, tools: [tool] }, "user"), tool).toThrow(tool);
    }
    expect(() => saveAgentSpec(app, { ...profile, tools: ["group:browser"] }, "user")).toThrow(/browser_tabs/);
    expect(() => saveRaw(app, "agent", profile.name, "---\ndescription: 答疑助手\nguest: {}\ntools: [continue_agent_work]\n---\n查资料。")).toThrow(/run_agent/);
    expect(requireGuestSpec(app, profile.name).tools).toEqual(["search"]);
    saveAgentSpec(app, { ...profile, status: "draft" }, "user");
    expect(() => requireGuestSpec(app, profile.name)).toThrow(/启用/);
  } finally { app.db.close(); }
});

it("访客名单只收凭据插件登记的命令，结构化保存和原文保存都指出出错的项", async () => {
  const app = await testApp();
  const drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), provides: { commands: [{ name: "acct" }] } });
  app.config.security.protectedCommands = [{ name: "other-cli", state: [], loginEnv: [] }];
  try {
    const allow = [{ command: "acct", subcommands: ["user get"], except: ["user get all"], readOnly: true }];
    const spec = saveAgentSpec(app, { ...profile, guest: { allow, approver: "members" } }, "user");
    expect(spec.guest).toMatchObject({ allow, approver: "members" });
    expect(() => saveAgentSpec(app, { ...profile, tools: ["group:lark-msg"] }, "user")).toThrow("request_command_approval");
    for (const command of ["other-cli", "unknown"]) {
      expect(() => saveAgentSpec(app, { ...profile, guest: { allow: [...allow, { command }] } }, "user")).toThrow(`第 2 项的命令「${command}」`);
    }
    for (const entry of ["{}", "null", "{ command: ' ' }", "{ command: acct, subcommands: [''] }", "{ command: acct, subcommands: [] }", "{ command: acct, except: [] }",
      "{ command: acct, subcommands: ['--json user'] }", "{ command: acct, prefix: [user] }", "{ command: unknown }"]) {
      const raw = `---\ndescription: 答疑\ntools: [search]\nguest:\n  allow: [{command: acct}, ${entry}]\n---\n查资料。`;
      expect(() => saveRaw(app, "agent", profile.name, raw), entry).toThrow(/"allow",\s+1|第 2 项/);
    }
    expect(requireGuestSpec(app, profile.name).guest).toEqual(spec.guest);
  } finally { drop(); app.db.close(); }
});

it("访客档案保存时核对子命令前的参数名和带值写法，运行时列出可选参数", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), provides: { commands: [{ name: "acct" }] } });
  try {
    const command = "acct", subcommands = ["user get"], lead = ["--site=", "--json"];
    const allow = [{ command, subcommands, lead }];
    const spec = saveAgentSpec(app, { ...profile, guest: { allow } }, "user");
    expect(requireGuestSpec(app, profile.name).guest.allow).toEqual(allow);
    const prep = await prepareRun(app, { actor: { spec }, role: "guest", guestTurn: true, userId: "owner", runId: null, spaceId: "personal" });
    try {
      expect(prep.system).toContain("acct [--site=<值>] [--json] user get");
      expect(prep.system).toContain("其他调用等审批卡批准");
    } finally { await revokeToolToken(prep.token); }
    const wide = saveAgentSpec(app, { ...profile, guest: { allow: [{ command, subcommands: ["  user   get ", "log"], except: ["log tail"], readOnly: true, lead }] } }, "user");
    expect(wide.guest?.allow?.[0].subcommands).toEqual(["user get", "log"]);
    const queries = await prepareRun(app, { actor: { spec: wide }, role: "guest", guestTurn: true, userId: "owner", runId: null, spaceId: "personal" });
    try {
      expect(queries.system).toContain("`acct [--site=<值>] [--json]`，子命令限 user get、log，不含 log tail，只能查询");
      expect(queries.system).not.toContain("审批卡");
    } finally { await revokeToolToken(queries.token); }
    for (const [entry, error] of [
      [{ command, subcommands, lead: ["site"] }, "以 - 开头"],
      [{ command, subcommands, lead: ["--"] }, "不能包含 --"],
      [{ command, subcommands, lead: ["--json", "--json"] }, "重复"],
      [{ command, subcommands, lead: ["--site=", "--site"] }, "重复"],
      [{ command, lead }, "要先写 subcommands 或 except"],
    ] as const) {
      const raw = `---\ndescription: 答疑\ntools: [search]\nguest:\n  allow: [${JSON.stringify(entry)}]\n---\n查资料。`;
      expect(() => saveRaw(app, "agent", profile.name, raw)).toThrow(error);
    }
    expect(() => saveAgentSpec(app, { ...profile, guest: { allow: [{ command, lead }] } }, "user")).toThrow("要先写 subcommands 或 except");
  } finally { drop(); app.db.close(); }
});

it("有档案管理权的成员不能通过 save_agent 授予访客命令权限", async () => {
  const app = await testApp();
  try {
    await saveRole(app, { id: "profiles", name: "档案管理", scope: "global", permissions: ["agents.manage"] });
    await createUser(app, { id: "member", name: "小林", role: "profiles" });
    const ctx = { app, actor: "agent" as const, userId: "member", runId: null, spaceId: "personal", spaces: null, tools: null };
    for (const guest of [{ allow: [{ command: "acct" }] }, { approver: "members" }]) {
      const denied = await callTool(ctx, "save_agent", { ...profile, guest });
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain("只有本人能设置访客命令");
    }
  } finally { app.db.close(); }
});

it("访客档案明确列出的命令工具可以用，申请审批限提问的群和机器人", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    ownerLogin: async () => ({ user: "demo" }), provides: { commands: [{ name: "acct" }, { name: "other-cli" }] } });
  const tools = ["run_protected_command", "request_command_approval"];
  const spec = saveAgentSpec(app, { ...profile, tools, guest: { allow: [{ command: "acct", subcommands: ["user get"] }] } }, "user");
  const runId = (await createRun(app, { kind: "guest", userId: "owner", spaceId: "personal", title: "访客提问",
    input: { guestSpec: spec.name, chatId: "oc_project", bot: "duty" } })).id;
  const prep = await prepareRun(app, { actor: { spec }, role: "guest", guestTurn: true, userId: "owner", runId, spaceId: "personal" });
  setLarkBotClient("duty", { im: { message: { get: async () => ({ data: { items: [{ chat_id: "oc_other" }] } }) } } } as never);
  try {
    expect([...prep.tools]).toEqual(tools);
    expect(prep.mcp.env).toMatchObject({ OMEM_GUEST_SPEC: spec.name });
    expect(prep.system).toContain("acct user get");
    expect(prep.system).not.toContain("other-cli");
    const ctx = (await toolContextForToken(app, prep.token))!;
    for (const target of [{ chat_id: "oc_other" }, { reply_to: "om_other" }]) {
      const denied = await callTool(ctx, "request_command_approval", { ...target, command: "acct", args: ["user", "get"],
        approvers: ["本人"], title: "查询", summary: "查项目 A 的资料" });
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain("本次任务不能往这个飞书会话发消息");
    }
    expect(ctx.larkChats).toEqual([]);
  } finally { setLarkBotClient("duty", null); await revokeToolToken(prep.token); drop(); app.db.close(); }
});

it("gives the guest token only profile tools, with no hidden skill, space, personal login or external MCP", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  await createSpace(app, { id: "project", name: "项目 A" });
  for (const name of ["listed", "unlisted", "mounted"]) await saveSkill(app, { name, description: name + " description", body: name + " body" }, "user");
  await updateSpace(app, "project", { settings: { skills: ["mounted"] } });
  const tools = ["search", "read_source", "list_skills", "read_skill"];
  const spec = saveAgentSpec(app, { ...profile, skills: ["listed"], tools, writes: true, mcp: { extra: { command: "unused" } } }, "user");
  const input = { role: "guest" as const, guestTurn: true, userId: "owner", runId: null, spaceId: "project", spaces: ["project"], readScope: ["project"] };
  const prep = await prepareRun(app, {
    ...input, actor: { spec: { ...spec, tools: [...tools, "browser_read", "run_agent"] } },
    addTools: ["list_pages"], fullAccess: true, lessons: "personal-lesson", lark: { chats: ["other"] },
  });
  try {
    expect([...prep.tools]).toEqual(tools);
    expect(prep).toMatchObject({ allowWrites: false, fullAccess: false, modes: ["read-only"], recall: null, skillSuggest: null, lessonIds: [], extraMcp: {} });
    expect(prep.mcp.env).toMatchObject({ OMEM_DESKTOP_TOOLS: "off" });
    expect(prep.system).toContain("listed description");
    expect(prep.system).not.toMatch(/unlisted description|mounted description|personal-lesson/);
    const ctx = (await toolContextForToken(app, prep.token))!;
    expect(ctx).toMatchObject({ role: "guest", spec: profile.name, commandHomeUser: null, larkChats: [], spaces: ["project"], writable: [] });
    const list = await callTool(ctx, "list_skills", {});
    expect(list.text).toBe("- listed：listed description");
    expect((await callTool(ctx, "read_skill", { name: "listed" })).text).toContain("listed body");
    for (const name of ["unlisted", "mounted"]) expect((await callTool(ctx, "read_skill", { name })).isError).toBe(true);
    expect((await callTool(ctx, "search", { space: "personal", query: "资料" })).isError).toBe(true);
    const bare = await prepareRun(app, { ...input, actor: { spec: { ...spec, skills: [] } } });
    expect([...bare.tools]).toEqual(["search", "read_source"]);
    await revokeToolToken(bare.token);
  } finally { await revokeToolToken(prep.token); app.db.close(); }
});

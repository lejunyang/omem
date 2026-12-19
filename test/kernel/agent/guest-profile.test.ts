import { expect, it } from "vitest";
import { callTool, revokeToolToken } from "../../../src/agents/tools.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { requireGuestSpec, saveAgentSpec, saveRaw, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { toolContextForToken } from "../../../src/kernel/tools/tokens.ts";
import { testApp } from "../../helpers.ts";

const profile = { name: "help-desk", description: "答疑助手", prompt: "查资料答疑。", tools: ["search"], guest: {} };

it("checks guest settings on structured and raw saves, including tool groups and aliases", () => {
  const app = testApp();
  try {
    expect(saveAgentSpec(app, profile, "user").guest).toEqual({ notice: "", commands: ["help", "stop"], perDay: 30, perChatDay: 200 });
    expect(() => saveAgentSpec(app, { ...profile, fullAccess: true }, "user")).toThrow(/fullAccess/);
    expect(() => saveAgentSpec(app, { ...profile, tools: [] }, "user")).toThrow(/tools/);
    expect(() => saveAgentSpec(app, { ...profile, guest: { commands: ["help", "as"] } }, "user")).toThrow(/\/as/);
    for (const tool of ["run_agent", "ask_agent", "dispatch_work", "browser_replay", "borrow_browser_profile", "web_read",
      "delegate_code", "remember", "write_page", "save_skill", "lark_send", "request_command_approval",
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

it("gives the guest token only profile tools, with no hidden skill, space, personal login or external MCP", async () => {
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  createSpace(app, { id: "project", name: "项目 A" });
  for (const name of ["listed", "unlisted", "mounted"]) saveSkill(app, { name, description: name + " description", body: name + " body" }, "user");
  updateSpace(app, "project", { settings: { skills: ["mounted"] } });
  const tools = ["search", "read_source", "list_skills", "read_skill"];
  const spec = saveAgentSpec(app, { ...profile, skills: ["listed"], tools, writes: true, mcp: { extra: { command: "unused" } } }, "user");
  const input = { role: "guest" as const, guestTurn: true, userId: "owner", runId: null, spaceId: "project", spaces: ["project"], readScope: ["project"] };
  const prep = prepareRun(app, {
    ...input, actor: { spec: { ...spec, tools: [...tools, "browser_read", "run_agent"] } },
    addTools: ["list_pages"], fullAccess: true, lessons: "personal-lesson", lark: { chats: ["other"] },
  });
  try {
    expect([...prep.tools]).toEqual(tools);
    expect(prep).toMatchObject({ allowWrites: false, fullAccess: false, modes: ["read-only"], recall: null, skillSuggest: null, lessonIds: [], extraMcp: {} });
    expect(prep.mcp.env).toMatchObject({ OMEM_DESKTOP_TOOLS: "off" });
    expect(prep.system).toContain("listed description");
    expect(prep.system).not.toMatch(/unlisted description|mounted description|personal-lesson/);
    const ctx = toolContextForToken(app, prep.token)!;
    expect(ctx).toMatchObject({ role: "guest", spec: profile.name, commandHomeUser: null, larkChats: [], spaces: ["project"], writable: [] });
    const list = await callTool(ctx, "list_skills", {});
    expect(list.text).toBe("- listed：listed description");
    expect((await callTool(ctx, "read_skill", { name: "listed" })).text).toContain("listed body");
    for (const name of ["unlisted", "mounted"]) expect((await callTool(ctx, "read_skill", { name })).isError).toBe(true);
    expect((await callTool(ctx, "search", { space: "personal", query: "资料" })).isError).toBe(true);
    const bare = prepareRun(app, { ...input, actor: { spec: { ...spec, skills: [] } } });
    expect([...bare.tools]).toEqual(["search", "read_source"]);
    revokeToolToken(bare.token);
  } finally { revokeToolToken(prep.token); app.db.close(); }
});

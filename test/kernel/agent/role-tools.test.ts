import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { applyProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { skillCandidates } from "../../../src/loops/improve/replay-skills.ts";
import { roleState, roleTools, setRoleTools } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { handInTools, loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { DEFAULT_SPEC_TOOLS, readAgentSpec, saveAgentSpec, saveRaw, saveSkill, setSkillStatus, skillHeld } from "../../../src/kernel/agent/prompt/specs.ts";
import { expandTools, SEARCH_PLAN_TOOLS } from "../../../src/agents/tool-help.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { testApp } from "../../helpers.ts";

it("只有主助手对话能保存判断方案和检索方式，精读只能读和提议判断方案", async () => {
  const { peerToolNames } = await import("../../../src/kernel/agent/host/peer-agent.ts");
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const read = "read_decision_plan", save = "save_decision_plan", propose = "propose_decision_plan";
  const plans = [read, save, propose, ...SEARCH_PLAN_TOOLS];
  const selected = async (options: Parameters<typeof prepareRun>[1]) => {
    const prep = await prepareRun(app, options);
    const result = plans.filter(t => prep.tools.has(t));
    await revokeToolToken(prep.token);
    return result;
  };
  const chat = { actor: { role: "assistant" }, spaceId: "personal", runId: null, scene: { chat: true, kind: "ask" } } as const;
  expect(await selected(chat)).toEqual([read, save, ...SEARCH_PLAN_TOOLS]);
  for (const role of ["member", "viewer", "observer"]) {
    const { id } = await createUser(app, { id: role, name: "小林", role });
    const tools = await selected({ ...chat, userId: id, spaceId: personalSpaceId(id) });
    if (role === "member") expect(tools).toEqual([read, save, ...SEARCH_PLAN_TOOLS]);
    else for (const t of [save, ...SEARCH_PLAN_TOOLS]) expect(tools).not.toContain(t);
  }
  expect(await selected({ ...chat, guestTurn: true })).toEqual([]);
  expect(await selected({ ...chat, scene: { chat: false, kind: "agent" } })).toEqual([]);
  for (const role of ["guest", "heartbeat", "dreamer"] as const)
    expect(await selected({ ...chat, actor: { role }, addTools: plans })).toEqual([]);
  const run = await createRun(app, { kind: "ingest", title: "整理项目 A", spaceId: "personal", userId: "owner" });
  expect(await selected({ actor: { role: "ingest" }, runId: run.id, spaceId: "personal", scene: { chat: false, kind: "ingest" } })).toEqual([read, propose]);
  expect(plans.filter(t => peerToolNames().has(t))).toEqual([]);
  expect(handInTools({}, plans)).toEqual([]);
  app.db.close();
});

describe("picking tools by group", () => {
  it("keeps the owner's pick for a built-in role as an overlay: the role goes on following the source", async () => {
    const app = await testApp();
    const before = roleTools(app, "assistant");
    expect(before).toMatchObject({ changed: false, fixed: false });
    expect(before.tools).toEqual(before.base);
    expect(before.tools).toContain("group:memory");
    expect(loadRole("assistant", app).tools).toContain("forget");

    // Leave one tool of a whole group out, add a single tool the role did not have.
    const extra = "plugin_query";
    expect(loadRole("assistant", app).tools).not.toContain(extra);
    setRoleTools(app, "assistant", [...before.base, "-forget", extra]);
    expect(roleState(app, "assistant")).toMatchObject({ customized: false, overlay: { tools: { add: ["-forget", extra], remove: [] } } });
    expect(roleTools(app, "assistant")).toMatchObject({ changed: true, base: before.base });
    const tools = loadRole("assistant", app).tools;
    expect(tools).not.toContain("forget");
    expect(tools).toContain("remember");
    expect(tools).toContain(extra);

    // Dropping a whole group takes its tools away; the source's own exclusions stay as they were.
    setRoleTools(app, "assistant", before.base.filter((t) => t !== "group:learning"));
    expect(roleState(app, "assistant").overlay.tools).toEqual({ add: [], remove: ["group:learning"] });
    expect(loadRole("assistant", app).tools).not.toContain("create_card");
    expect(loadRole("assistant", app).tools).toContain("forget");

    // Back to what the version lists: nothing of the owner's is left.
    setRoleTools(app, "assistant", before.base);
    expect(roleTools(app, "assistant")).toMatchObject({ changed: false, tools: before.base });
    expect(roleState(app, "assistant")).toMatchObject({ customized: false, overlay: { tools: { add: [], remove: [] } } });
  });

  it("does not let a role lose the tool it hands its result in with, nor widen what a guest role reaches", async () => {
    const app = await testApp();
    const planner = roleTools(app, "wiki-planner");
    expect(planner.handIn).toEqual(["submit_plan"]);
    expect(() => setRoleTools(app, "wiki-planner", planner.base.filter((t) => t !== "submit_plan"))).toThrow(/靠 submit_plan 交结果/);
    setRoleTools(app, "wiki-planner", planner.base.filter((t) => t !== "move_page"));
    expect(loadRole("wiki-planner", app).tools).toEqual(expect.arrayContaining(["submit_plan", "write_page"]));
    expect(loadRole("wiki-planner", app).tools).not.toContain("move_page");

    expect(roleTools(app, "guest").fixed).toBe(true);
    expect(() => setRoleTools(app, "guest", [...roleTools(app, "guest").base, "remember"])).toThrow(/回答访客/);
    expect(() => setRoleTools(app, "assistant", ["group:read", "group:nope"])).toThrow(/没有这些工具分组：group:nope/);
    expect(() => setRoleTools(app, "no-such-role", [])).toThrow(/没有内置角色/);
  });

  it("a profile's tools take groups and exclusions too, and a group that does not exist is refused", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "reader", description: "只读查资料", tools: ["group:read", "group:wiki", "-write_page", "recall"], prompt: "查资料。" }, "user");
    expect(readAgentSpec(app, "reader").tools).toEqual(["group:read", "group:wiki", "-write_page", "recall"]);
    const given = expandTools(readAgentSpec(app, "reader").tools);
    expect(given).toEqual(expect.arrayContaining(["search", "read_page", "recall"]));
    expect(given).not.toContain("write_page");
    // A role's own hand-in tools never come with a group.
    expect(given).not.toContain("submit_plan");
    expect(() => saveAgentSpec(app, { name: "reader", tools: ["group:nope"] }, "user")).toThrow(/没有这些工具分组：group:nope/);
    const raw = (field: string) => saveRaw(app, "agent", "reader", `---\ndescription: 只读查资料\n${field}\n---\n查资料。`);
    expect(() => raw("tools: [group:nope]")).toThrow(/没有这些工具分组：group:nope/);
    expect(() => raw("ai: {use: [nope]}")).toThrow(/不认识的 AI 组：nope/);
    expect(readAgentSpec(app, "reader").tools).toContain("group:wiki");
  });

  it("a suggestion that takes a tool away or adds one works on groups and on the default read tools", async () => {
    const app = await testApp();
    // The tool comes with a whole group: it is left out of the group, not looked for by name.
    const off = await createProposal(app, { target: "assistant", kind: "settings", title: "不用忘记", reason: "它不该删记忆", content: { remove_tools: ["forget"] }, runId: null });
    await applyProposal(app, off, "owner");
    expect(loadRole("assistant", app).tools).not.toContain("forget");
    expect(roleTools(app, "assistant").tools).toContain("-forget");
    // Adding it back takes the exclusion away.
    const on = await createProposal(app, { target: "assistant", kind: "settings", title: "还是要", reason: "要清理过期的", content: { add_tools: ["forget"] }, runId: null });
    await applyProposal(app, on, "owner");
    expect(loadRole("assistant", app).tools).toContain("forget");
    expect(roleTools(app, "assistant").tools).not.toContain("-forget");

    // A profile that lists no tools has the default read tools: adding one keeps them.
    saveAgentSpec(app, { name: "plain", description: "默认工具", prompt: "查资料。" }, "user");
    expect(readAgentSpec(app, "plain").tools).toEqual([]);
    const more = await createProposal(app, { target: "plain", kind: "settings", title: "能记", reason: "要记下结论", content: { add_tools: ["remember"] }, runId: null });
    await applyProposal(app, more, "owner");
    expect(readAgentSpec(app, "plain").tools).toEqual([...DEFAULT_SPEC_TOOLS, "remember"]);
  });

  it("turning a skill off keeps its frontmatter and marks it as the owner's decision; a draft is never a replay candidate", async () => {
    const app = await testApp();
    await saveSkill(app, { name: "weekly-note", description: "写周报的做法", body: "先列事实。", status: "draft" }, "agent");
    // A draft is a skill somebody switched off: the nightly replay does not try it out (it tries waiting proposals).
    expect(await skillCandidates(app)).toEqual([]);
    // An agent enabling it, then the owner turning it off: held, and other frontmatter untouched.
    writeFileSync(join(app.libraryDir, "_skills", "weekly-note", "SKILL.md"), ["---", "name: weekly-note", "description: 写周报的做法", "status: draft", "requires: [ai:image]", "---", "", "先列事实。", ""].join("\n"));
    setSkillStatus(app, "weekly-note", "active", "agent");
    expect(readFileSync(join(app.libraryDir, "_skills", "weekly-note", "SKILL.md"), "utf8")).toContain("requires:");
    expect(skillHeld(app, "weekly-note")).toBe(false);
    setSkillStatus(app, "weekly-note", "draft", "user");
    const raw = readFileSync(join(app.libraryDir, "_skills", "weekly-note", "SKILL.md"), "utf8");
    expect(raw).toContain("status: draft");
    expect(raw).toContain("requires:");
    expect(skillHeld(app, "weekly-note")).toBe(true);
    // Enabled again by the owner: the mark goes with the draft status.
    setSkillStatus(app, "weekly-note", "active", "user");
    expect(skillHeld(app, "weekly-note")).toBe(false);
  });
});

describe("the roles that hand in findings and profiles", () => {
  it("name tools that exist: 整理 hands in findings instead of propose_item_update, work-state may write a shared profile fact", async () => {
    const app = await testApp();
    const { toolList } = await import("../../../src/agents/tools.ts");
    const known = new Set(toolList().map((t) => t.name));
    for (const role of ["ingest", "work-state"] as const) expect(loadRole(role, app).tools.filter((t) => !known.has(t)), role).toEqual([]);
    expect(loadRole("ingest", app).tools).toEqual(expect.arrayContaining(["record_findings", "update_profile", "read_profile", "read_findings"]));
    expect(loadRole("ingest", app).tools).not.toContain("propose_item_update");
    expect(loadRole("work-state", app).tools).toContain("update_profile");
  });
});

it("gives all five writing and reviewing roles add_asks alongside memory verdicts", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  for (const role of ["wiki-writer", "distill-scout", "file-scout", "dreamer", "memory-reviewer"] as const) {
    const prep = await prepareRun(app, { actor: { role }, spaceId: "personal", runId: null, scene: { chat: false, kind: role === "dreamer" ? "dream" : role === "wiki-writer" ? "wiki-write" : role === "memory-reviewer" ? "memory-review" : role } });
    expect(prep.tools.has("add_asks"), role).toBe(true);
    await revokeToolToken(prep.token);
  }
  expect(loadRole("memory-reviewer", app).tools).toContain("review_memories");
  app.db.close();
});

it("does not require a hand-in tool that a narrowed run had taken away", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  // The Wiki writer hands open questions in with settle_wiki_question; a method batch narrows it to the skill tools.
  const declared = loadRole("wiki-writer", app).tools;
  expect(declared).toContain("settle_wiki_question");
  const method = ["settle_nominations", "read_run", "list_skills", "read_skill", "save_skill", "search", "read_source"];
  const selected = [...declared, "settle_nominations", "read_run", "list_skills", "save_skill"];
  expect(handInTools({}, selected)).toEqual(expect.arrayContaining(["settle_wiki_question", "settle_nominations"]));
  const required = handInTools({ investigationTools: method }, selected);
  expect(required).toContain("settle_nominations");
  expect(required).not.toContain("settle_wiki_question");
  const prep = await prepareRun(app, { actor: { role: "wiki-writer" }, spaceId: "personal", runId: null, scene: { chat: false, kind: "distill" }, addTools: ["settle_nominations", "read_run", "list_skills", "save_skill"], investigationTools: method });
  expect(required.filter((t) => !prep.tools.has(t))).toEqual([]);
  await revokeToolToken(prep.token);
  app.db.close();
});

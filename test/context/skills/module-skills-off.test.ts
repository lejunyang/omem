import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { findAgentSpec, findSkill, readSkill, saveAgentSpec, saveSkill, seedBuiltinSkills, spaceSkillNames } from "../../../src/kernel/agent/prompt/specs.ts";
import { updateRoleMeta } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { roleFile, roleGroupOf, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { contextActive } from "../../../src/kernel/modules/context-state.ts";
import { extensions } from "../../../src/kernel/modules/extension-points.ts";
import { enabledModules, syncModules } from "../../../src/kernel/modules/host.ts";
import { getSpace } from "../../../src/core/spaces.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import * as agentSkills from "../../../src/context/skills/agent-skills.ts";
import { skillsModule } from "../../../src/context/skills/module.ts";
import { findPersonalSkill, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { notePersonalSkillRead, promoteTick } from "../../../src/context/skills/skill-promote.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { applyProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { browserContext } from "../../../src/context/search/browser/browser-context.ts";
import { applyReviewSkill } from "../../../src/loops/improve/proposals/learning.ts";
import { runCommand } from "../../../src/loops/chat/commands.ts";
import { rested, testApp, testHome, until, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["skills"] } };
const tools = ["list_skills", "read_skill", "share_skill", "organize_skills", "save_skill"];
// The skills group stays in the core: it also holds the profile tools, which stay with the skills module off.
const profileTools = ["save_agent", "propose_profile_change", "read_change", "revise_proposal"];
const consumers = ["skill-organize", "skills.agent-skills", "skills.promote"];
const AGENTS = { g: "agents.manage" };
// The rules as kernel/identity/routes.ts had them with every module on (GET /api/skills: the later cap("agents.view") won).
const rules = {
  "GET /api/skills": { cap: "agents.view", at: "global" },
  "GET /api/skills/:name": { cap: "agents.view", at: "global" }, "PUT /api/skills/:name": AGENTS, "PUT /api/skills/:name/status": AGENTS, "DELETE /api/skills/:name": AGENTS,
  "GET /api/skills/:name/files": { cap: "agents.view", at: "global" }, "GET /api/skills/:name/file": { cap: "agents.view", at: "global" }, "PUT /api/skills/:name/file": AGENTS, "DELETE /api/skills/:name/file": AGENTS,
  "POST /api/skills/:name/builtin-reset": AGENTS,
  "GET /api/skill-groups": AGENTS, "GET /api/skill-groups/:id": AGENTS, "PUT /api/skill-groups": "owner", "PUT /api/skill-groups/:id": "owner",
  "POST /api/agent-skills/sweep": "owner", "POST /api/agent-skills/organize": "owner",
  "GET /api/my/skills": "self", "GET /api/my/skills/:name": "self", "PUT /api/my/skills/:name": "self", "PUT /api/my/skills/:name/status": "self",
  "DELETE /api/my/skills/:name": "self", "GET /api/my/skills/:name/file": "self",
  "GET /api/skills/personal-stats": "owner", "GET /api/members/:id/skills": "owner", "GET /api/members/:id/skills/:name": "owner",
};
// Stay with the core: the takeover's setting and putting the folders back, and sharing one's own skill.
const core = {
  "PUT /api/agent-skills/settings": "owner", "POST /api/agent-skills/restore": "owner",
  "GET /api/skills/share-asks/:askId/proposal": "self", "POST /api/skills/:name/take-back": "owner", "POST /api/my/skills/:name/share": "self",
};
const headings = ["## 这个空间和仓库的技能", "## 可用技能", "## 本人自己的技能"];
const names = ["release-notes", "delivery-check", "my-weekly"];
const files = ["_skills/delivery-check/SKILL.md", "_skills/release-notes/SKILL.md", "_users/owner/skills/my-weekly/SKILL.md", "_users/editor/skills/weekly/SKILL.md"];
const server = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const split = (key: string) => key.split(" ") as ["GET" | "POST" | "PUT" | "DELETE", string];
const agent = (app: App): ToolContext => ({ app, runId: null, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) });

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  syncModules({});
  registeredRoutes.clear();
  await vi.dynamicImportSettled();
});

/** 项目 A mounts one team skill, the owner and 小王 have skills of their own, 小林 manages 项目 A. */
async function fixture(app: App) {
  await createUser(app, { id: "editor", name: "小王", role: "member" });
  await createUser(app, { id: "lead", name: "小林", role: "member" });
  await createSpace(app, { id: "shop", name: "项目 A" });
  await addMember(app, "shop", "editor", "editor");
  await addMember(app, "shop", "lead", "manager");
  await setAssist(app, { defaults: { skills: true } });
  await saveSkill(app, { name: "delivery-check", description: "核对项目 A 的配送验收", body: "逐项核对。" }, "user");
  await saveSkill(app, { name: "release-notes", description: "整理项目 A 的发布说明", body: "先列变更。" }, "user");
  await updateSpace(app, "shop", { settings: { skills: ["release-notes"] } });
  savePersonalSkill(app, "owner", { name: "my-weekly", description: "本人整理周报的做法", body: "先分项目。" }, "user");
  savePersonalSkill(app, "editor", { name: "weekly", description: "整理周报", body: "先列进度。" }, "user");
  savePersonalSkill(app, "editor", { name: "handover", description: "交接清单", body: "列出未完成的事。" }, "user");
  for (let i = 0; i < 5; i++) await notePersonalSkillRead(app, "editor", "weekly", `run-${i}`);
}

async function assistant(app: App) {
  app.baseUrl ||= "http://127.0.0.1:1";
  return prepareRun(app, { actor: { role: "assistant" }, spaceId: "shop", runId: null, userId: "owner" });
}

it("全开时技能的接口规则、角色、运行种类、工具和消费者与搬进模块前一致", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    await fixture(app);
    expect(skillsModule.adopts).toEqual({ roles: ["skill-organizer"], runKinds: ["skill-organize"] });
    expect(skillsModule.routes!.rules).toEqual(rules);
    expect(skillsModule.routes!.legacy!.sort()).toEqual(Object.keys(rules).filter(k => !k.split(" ")[1].startsWith("/api/skills/")).sort());
    for (const [key, rule] of Object.entries({ ...rules, ...core })) {
      expect(ROUTE_RULES[key], key).toEqual(rule);
      expect(registeredRoutes.has(key), key).toBe(true);
    }
    for (const name of tools) expect(toolList().find(t => t.name === name)?.module, name).toBe("skills");
    for (const name of profileTools) expect(toolList().find(t => t.name === name)?.module, name).toBeUndefined();
    expect(TOOL_GROUPS.find(g => g.id === "skills")?.tools).toEqual([...tools.slice(0, 2), "save_skill", "share_skill", "organize_skills", ...profileTools]);
    expect(loadRole("skill-organizer", app).name).toBe("skill-organizer");
    expect(roleFile("skill-organizer").pathname).toMatch(/context\/skills\/roles\/skill-organizer\.md$/);
    expect(upkeepRoles.has("skill-organizer")).toBe(true);
    expect(roleGroupOf("skill-organizer")?.roles).toEqual(["skill-organizer", "dreamer", "memory-reviewer", "memory-organizer"]);
    expect(__testHandlers.has("skill-organize")).toBe(true);
    expect(contextConsumers().filter(c => c.owner === "skills").map(c => c.consumer.id)).toEqual(consumers);
    expect(extensions("personalSkillLines")).toHaveLength(1);

    const prepared = await assistant(app);
    for (const name of ["list_skills", "read_skill"]) expect(prepared.tools.has(name)).toBe(true);
    for (const text of [...headings, ...names]) expect(prepared.system).toContain(text);
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭撤下技能的工具、注入、接口、整理和晋升提示，接管设置、还原和分享审批照常；再开恢复，技能文件不变", async () => {
  const home = await testHome();
  let app = await testApp(home);
  await fixture(app);
  const snapshot = () => files.map(f => readFileSync(join(app.libraryDir, f), "utf8"));
  const before = snapshot();
  // Never the agents' real folders: the sweep and the status are stand-ins.
  const tick = vi.spyOn(agentSkills, "tickAgentSkills").mockResolvedValue(null);
  vi.spyOn(agentSkills, "takeOverStatus").mockResolvedValue({ takeOver: true } as unknown as Awaited<ReturnType<typeof agentSkills.takeOverStatus>>);
  const queued = await createRun(app, { kind: "skill-organize", userId: "owner", spaceId: "personal", title: "整理技能分组" });
  app.db.close();

  writeHomeConfig(home, closed);
  // A run queued before the restart is cancelled by the worker (in a child: the worker starts once per process).
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      const done = await waitForRun(app, ${JSON.stringify(queued.id)});
      assert.equal(done.status, "cancelled");
      assert.equal(done.error, "模块 skills 已关闭");
    } finally { stopWorker(); app.db.close(); }
  `], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  for (const config of [closed, {}]) {
    const off = config === closed;
    writeHomeConfig(home, config);
    app = await testApp(home);
    // The settings file was written anew: members may have skills of their own again.
    await setAssist(app, { defaults: { skills: true } });
    const http = await server(app);
    try {
      // Registrations.
      for (const name of tools) expect(toolList().some(t => t.name === name), name).toBe(!off);
      for (const name of profileTools) expect(toolList().some(t => t.name === name), name).toBe(true);
      expect(TOOL_GROUPS.some(g => g.id === "skills")).toBe(true);
      expect(roleNames.includes("skill-organizer")).toBe(!off);
      expect(upkeepRoles.has("skill-organizer")).toBe(!off);
      if (off) expect(() => loadRole("skill-organizer", app)).toThrow(/模块 skills 已关闭/);
      expect(__testHandlers.has("skill-organize")).toBe(!off);
      expect(contextConsumers().filter(c => c.owner === "skills").map(c => c.consumer.id)).toEqual(off ? [] : consumers);
      expect(contextActive("skills")).toBe(!off);
      expect(extensions("personalSkillLines")).toHaveLength(off ? 0 : 1);
      expect(enabledModules().includes(skillsModule)).toBe(!off);
      if (off) expect((await callTool(agent(app), "list_skills", {})).isError).toBe(true);

      // The assistant and its role text start as before; the skill sections are left out.
      const prepared = await assistant(app);
      expect(prepared.system).toContain("# 角色：");
      for (const name of ["list_skills", "read_skill"]) expect(prepared.tools.has(name)).toBe(!off);
      for (const name of profileTools.filter(t => loadRole("assistant", app).tools.includes(t))) expect(prepared.tools.has(name), name).toBe(true);
      for (const text of [...headings, ...names]) expect(prepared.system.includes(text), text).toBe(!off);

      // Routes: the module's go, the core's stay with the same rules.
      for (const [key, rule] of Object.entries(rules)) {
        const [method, url] = split(key);
        expect(http.hasRoute({ method, url }), key).toBe(!off);
        expect(ROUTE_RULES[key], key).toEqual(off ? undefined : rule);
        if (off) expect((await http.inject({ method, url: url.replace(":name", "weekly").replace(":id", "editor"), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
      }
      for (const [key, rule] of Object.entries(core)) {
        const [method, url] = split(key);
        expect(http.hasRoute({ method, url }), key).toBe(true);
        expect(ROUTE_RULES[key], key).toEqual(rule);
      }
      const restore = await http.inject({ method: "POST", url: "/api/agent-skills/restore", payload: {} });
      expect(restore.statusCode).toBe(404);
      expect(restore.json().error).toBe("没有可还原的备份");
      // Turning the takeover on saves the setting; the first sweep right away only with the module on.
      const calls = tick.mock.calls.length;
      expect((await http.inject({ method: "PUT", url: "/api/agent-skills/settings", payload: { takeOver: true } })).statusCode).toBe(200);
      expect(app.config.agentSkills.takeOver).toBe(true);
      expect(tick.mock.calls.length - calls).toBe(off ? 0 : 1);

      // Promotion hints: none while off, sent once back on.
      const sent = await promoteTick(app);
      expect(sent.map(h => h.kind === "alike" ? "" : h.name)).toEqual(off ? [] : expect.arrayContaining(["weekly"]));
      expect(!!await one(app.db, "select 1 from kv where key = ?", "personal-skill-asked:editor/weekly")).toBe(!off);

      if (off) {
        // The command line refuses taking skills in; putting the agents' folders back is not the module's.
        const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--home", home, "skills", ...args], { windowsHide: true, encoding: "utf8", timeout: 120000 });
        const takeOver = cli("take-over", "--dry-run");
        expect(takeOver.status).toBe(1);
        expect(takeOver.stderr).toContain("模块 skills 已关闭");
        const restored = cli("restore");
        expect(restored.status).toBe(1);
        expect(restored.stderr).toContain("没有可还原的备份");
        // Sharing one's own skill and deciding it go on: only the manager of 项目 A decides.
        const offered = await http.inject({ method: "POST", url: "/api/my/skills/handover/share", headers: { authorization: `Bearer ${await createApiToken(app, "editor")}` }, payload: { to: "shop", body: "列出未完成的事和负责人。" } });
        expect(offered.statusCode, offered.body).toBe(200);
        const card = (await listAsks(app, { userId: "lead", status: "pending" })).find(a => a.handler === "skill-share")!;
        expect(card).toMatchObject({ answerers: ["lead"] });
        await expect(answerAsk(app, card.id, { by: "editor", choice: 0 })).rejects.toMatchObject({ status: 403 });
        await answerAsk(app, card.id, { by: "lead", choice: 0 });
        expect(await one(app.db, "select status, resolved_by from profile_proposals where id = ?", offered.json().id)).toEqual({ status: "applied", resolved_by: "lead" });
        expect(findSkill(app, "handover")?.body).toContain("负责人");
        expect(findPersonalSkill(app, "editor", "handover")).toBeNull();
        expect(spaceSkillNames((await getSpace(app, "shop")).settings)).toContain("handover");
      }
      expect(snapshot()).toEqual(before);
      expect(await all(app.db, "select status, error from runs where id = ?", queued.id)).toEqual([{ status: "cancelled", error: "模块 skills 已关闭" }]);
    } finally { await http.close(); app.db.close(); }
  }
}, 180000);

it("每分钟的收取只在后台服务里起：接管开着时收取，停掉后不再排", async () => {
  const app = await testApp();
  const tick = vi.spyOn(agentSkills, "tickAgentSkills").mockResolvedValue(null);
  const organize = vi.spyOn(agentSkills, "scheduleSkillOrganize").mockResolvedValue(null);
  vi.useFakeTimers();
  try {
    expect(await skillsModule.start!({ app, background: false })).toBeUndefined();
    app.config.agentSkills.takeOver = true;
    const stop = await skillsModule.start!({ app, background: true });
    expect(stop).toBeTypeOf("function");
    // Asked after the queries before it, on another database later than the clock.
    const organized = async (times: number) => { await until(() => organize.mock.calls.length >= times); await rested(); expect(organize).toHaveBeenCalledTimes(times); };
    await vi.advanceTimersByTimeAsync(15_000);
    await organized(1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await organized(2);
    // Within the interval the takeover waits for its own minutes (agentSkills.everyMinutes).
    expect(tick).toHaveBeenCalledTimes(app.config.agentSkills.everyMinutes <= 1 ? 2 : 1);
    (stop as () => void)();
    await vi.advanceTimersByTimeAsync(180_000);
    await vi.dynamicImportSettled();
    expect(organize).toHaveBeenCalledTimes(2);
  } finally { app.db.close(); }
});

it("关着时核心里对技能的直接调用停下，再开照常：播种、技能提议、复盘改技能、对话命令、账号目录的入口", async () => {
  const home = await testHome();
  let app = await testApp(home);
  const account = mkdtempSync(join(tmpdir(), "omem-account-"));
  mkdirSync(join(account, ".claude"));
  await saveSkill(app, { name: "handover-check", description: "交接前核对", body: "列出未完成的事。", status: "draft" }, "user");
  const proposal = await createProposal(app, { target: "researcher", kind: "skill", title: "加一个核对来源的做法", reason: "复盘里两次漏了来源",
    content: { name: "source-check", description: "核对来源的做法", body: "每条结论配一个来源。" }, runId: null });
  app.db.close();
  for (const config of [closed, {}]) {
    const off = config === closed;
    writeHomeConfig(home, config);
    app = await testApp(home);
    try {
      // The built-in skills: not seeded while off; the first start with the module on catches up.
      const seeded = seedBuiltinSkills(app, fileURLToPath(new URL("../../../", import.meta.url)));
      expect(seeded.includes("research")).toBe(!off);
      expect(existsSync(join(app.libraryDir, "_skills", "research", "SKILL.md"))).toBe(!off);

      // A skill proposal waits while off (not adopted, not half adopted); adopted once on.
      if (off) await expect(() => applyProposal(app, proposal, "owner")).rejects.toThrow(/技能模块已关闭/);
      else await applyProposal(app, proposal, "owner");
      expect(await one(app.db, "select status from profile_proposals where id = ?", proposal)).toEqual({ status: off ? "pending" : "applied" });
      expect(!!findSkill(app, "source-check")).toBe(!off);
      expect(loadRole("researcher", app).skills.includes("source-check")).toBe(!off);
      // A review's skill change in use at once: refused while off.
      const review = () => applyReviewSkill({ app, runId: null, actor: "agent" }, { target: "researcher", title: "补一条复盘的做法", reason: "复盘",
        content: { name: "review-way", description: "复盘提的做法", body: "先看失败的轮次。" } });
      if (off) await expect(review).rejects.toThrow(/技能模块已关闭/);
      else expect((await review()).name).toBe("review-way");
      expect(!!findSkill(app, "review-way")).toBe(!off);

      // The chat commands that list and switch on skills.
      const thread = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
      const say = (text: string) => runCommand(app, thread, text, { userId: "owner", text });
      if (off) expect(await say("/skills")).toBe("技能模块已关闭。");
      else expect(await say("/skills")).toContain("handover-check（停用）");
      expect(await say("/approve skill handover-check")).toBe(off ? "技能模块已关闭。" : "技能 handover-check 已启用。");
      expect(readSkill(app, "handover-check").status).toBe(off ? "draft" : "active");

      // omem's entries in a new account folder while the takeover is on: none while off.
      app.config.agentSkills.takeOver = true;
      expect(agentSkills.writeAccountEntries(app, [account]).length > 0).toBe(!off);
      expect(existsSync(join(account, ".claude", "skills", "omem"))).toBe(!off);
      if (off) {
        // Changing groups does not rewrite the agents' folders while off (never the real ones: HOME is a stand-in).
        const fake = mkdtempSync(join(tmpdir(), "omem-home-"));
        mkdirSync(join(fake, "skills"));
        for (const name of ["HOME", "USERPROFILE", "CODEX_HOME", "TRAE_HOME", "CLAUDE_CONFIG_DIR"]) vi.stubEnv(name, fake);
        agentSkills.refreshAgentEntries(app);
        vi.unstubAllEnvs();
        expect(readdirSync(join(fake, "skills"))).toEqual([]);
        expect(existsSync(join(app.home, "agent-skills", "hubs"))).toBe(false);
      }
      app.config.agentSkills.takeOver = false;
    } finally { app.db.close(); }
  }
}, 180000);

it("网页旁的上下文：网站录下的技能只在技能模块开着时列出", async () => {
  // One app, the switch flipped in the process: the search process keeps the database open, and reopening it
  // right after closing can fail on Windows.
  const app = await testApp();
  try {
    await saveSkill(app, { name: "refund-guide", description: "项目 A 的退款操作", body: "先查订单。" }, "user");
    await run(app.db, "insert into remote_recordings(id,kind,target,status,dir,skill,user_id,created_at) values(?,'browser',?,'done','recordings',?,?,?)",
      "recording-1", "https://shop.example.com/refund", "refund-guide", "owner", "2026-11-29T00:00:00Z");
    for (const config of [closed, {}]) {
      syncModules(config);
      const near = await browserContext(app, "owner", { url: "https://shop.example.com/page" });
      const skills = near.groups.find(g => g.id === "skills");
      expect(skills?.id === "skills" ? skills.items.map(i => i.name) : []).toEqual(config === closed ? [] : ["refund-guide"]);
    }
  } finally { app.db.close(); }
});

describe("只读通路：技能模块关着时，角色或档案自己在 skills 里点名的技能", () => {
  const roleRun = async (app: App, actor: Parameters<typeof prepareRun>[1]["actor"]) => {
    app.baseUrl ||= "http://127.0.0.1:1";
    return prepareRun(app, { actor, spaceId: "shop", runId: null, userId: "owner" });
  };
  const heading = "## 角色自带的技能";

  it("researcher 读得到 research，读不到别的技能；点名只看角色和档案自己的 skills，再开回到技能目录", async () => {
    const home = await testHome();
    let app = await testApp(home);
    await fixture(app);
    await saveSkill(app, { name: "research", description: "调研公开资料的做法", body: "先列要回答的问题，再逐条找来源。" }, "user");
    await saveSkill(app, { name: "wiki-writing", description: "写 Wiki 页面的做法", body: "先列读者的三条问法。" }, "user");
    await saveSkill(app, { name: "trial-way", description: "还在试的做法", body: "草稿里的步骤。", status: "draft" }, "user");
    saveAgentSpec(app, { name: "shop-checker", description: "核对项目 A 的交付", prompt: "按交付清单核对。", skills: ["delivery-check", "trial-way", "no-such-skill"] }, "user");
    app.db.close();
    for (const config of [closed, {}]) {
      const off = config === closed;
      writeHomeConfig(home, config);
      app = await testApp(home);
      try {
        const researcher = await roleRun(app, { role: "researcher" });
        for (const name of ["list_skills", "read_skill"]) expect(researcher.tools.has(name), name).toBe(!off);
        // Its own skill: in full while off; with the module on it is in the directory, read with read_skill.
        expect(researcher.system.includes(heading)).toBe(off);
        expect(researcher.system.includes("### research：调研公开资料的做法\n\n先列要回答的问题，再逐条找来源。")).toBe(off);
        if (!off) expect(researcher.system).toContain("- research：调研公开资料的做法");
        // Nothing else: no other skill's text or entry, no directory, no personal skills.
        for (const text of ["先列读者的三条问法。", "逐项核对。", "先列变更。", "先分项目。", "### wiki-writing", "### delivery-check", "### release-notes"])
          expect(researcher.system, text).not.toContain(text);
        for (const text of ["## 可用技能", "## 这个空间和仓库的技能", "## 本人自己的技能", "delivery-check", "my-weekly"])
          expect(researcher.system.includes(text), text).toBe(!off);
        if (off) expect((await callTool(agent(app), "read_skill", { name: "wiki-writing" })).isError).toBe(true);

        // A profile names its own: the ones in use (not a draft, not a skill that is not there).
        const checker = await roleRun(app, { spec: findAgentSpec(app, "shop-checker")! });
        expect(checker.system.includes("### delivery-check：核对项目 A 的配送验收\n\n逐项核对。")).toBe(off);
        for (const text of ["### trial-way", "草稿里的步骤。", "no-such-skill", "### research"]) expect(checker.system, text).not.toContain(text);

        // Named in the role's text but not in its `skills`: not its own (wiki-planner mentions wiki-writing).
        const planner = await roleRun(app, { role: "wiki-planner" });
        expect(loadRole("wiki-planner", app).body).toContain("wiki-writing");
        expect(planner.system).not.toContain(heading);
        expect(planner.system).not.toContain("先列读者的三条问法。");
        // The main assistant names none.
        expect((await roleRun(app, { role: "assistant" })).system).not.toContain(heading);

        if (off) {
          // The role's declaration decides, not its name: given wiki-writing instead, researcher has that one.
          updateRoleMeta(app, "researcher", m => ({ ...m, skills: ["wiki-writing"] }), "user");
          const changed = (await roleRun(app, { role: "researcher" })).system;
          expect(changed).toContain("### wiki-writing：写 Wiki 页面的做法\n\n先列读者的三条问法。");
          expect(changed).not.toContain("先列要回答的问题");
          updateRoleMeta(app, "researcher", m => ({ ...m, skills: ["research"] }), "user");
        }
      } finally { app.db.close(); }
    }
  }, 180000);
});

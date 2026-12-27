import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { customizeRole, followRoleSource, listRoleStates, mergeRole, resetRole, roleOverrideText, roleSourceText, roleState, saveRoleOverride, simplifyRoleCopies } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { applyProposal, rejectProposal } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { reviewTask } from "../../../src/context/profiles/profile-jobs.ts";
import { profileDetail } from "../../../src/context/profiles/profiles.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { findSkill, readAgentSpec, saveAgentSpec, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../helpers.ts";
import { createUser } from "../../../src/core/users.ts";
import { assignRun, releaseAssignment } from "../../../src/kernel/identity/run-subjects.ts";

const ctxFor = async (app: Awaited<ReturnType<typeof testApp>>, extra: Record<string, unknown> = {}) =>
  (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", ...extra })))!;

/** Pretend the package's role source changed after the owner customized it. */
function changeBase(app: Awaited<ReturnType<typeof testApp>>, name: string, edit: (s: string) => string) {
  const base = join(app.libraryDir, "_roles", ".base", `${name}.md`);
  writeFileSync(base, edit(readFileSync(base, "utf8")));
}

describe("task routing in view", () => {
  it("shows the owner's candidates to runs that delegate, only while automatic choice is on", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.routing = { automatic: true, guidance: "评审用不同于编码的模型", candidates: [{ profile: "codex", model: "fast-1", when: "简单判断" }], choose: { conversation: "decision", rules: "decision", tasks: "off" }, pinnedFallback: "unavailable" };
    const main = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: null });
    expect(main.system).toContain("## 任务选型");
    expect(main.system).toContain("- codex / fast-1：简单判断");
    expect(main.system).toContain("评审用不同于编码的模型");
    // Time-of-day preferences are compared with the time each turn opens with; the load is looked up
    // (the instructions stay the same for a whole session, so neither is written into them).
    expect(main.system).toContain("按每轮消息开头的现在时间对照着选");
    expect(main.system).toContain("交办前用 list_ai_backends 看各模型现在的占用");
    expect(main.system).not.toMatch(/正在用 \d+\/\d+/);
    // A background role hands nothing on.
    expect((await prepareRun(app, { actor: { role: "ingest" }, spaceId: "personal", runId: null })).system).not.toContain("## 任务选型");
    app.config.agents.routing.automatic = false;
    expect((await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: null })).system).not.toContain("## 任务选型");
    app.db.close();
  });
});

describe("built-in roles as profiles", () => {
  it("list_agents 只给本人看完整配置，按本轮工具和源码声明提示可交办角色", async () => {
    const app = await testApp();
    const member = (await createUser(app, { id: "reader", name: "项目同学" })).id;
    const job = await createRun(app, { userId: "owner", kind: "agent", title: "核对材料" });
    try {
      saveAgentSpec(app, {
        name: "checks", description: "核对项目 A 材料", prompt: "查依据。", model: "demo-model", cwd: "private-workspace",
        tools: ["sample-tool"], skills: ["sample-skill"], mcp: { "private-search": { command: "demo" } },
      }, "user");
      // A local copy can change the text, but only the package declares a standalone worker.
      saveRoleOverride(app, "reviewer", roleSourceText("reviewer").replace("---\n", "---\ndelegate: true\n"));
      const directory = async (userId: string, tools: string[], runId: string | null = null) => {
        const result = await callTool(await ctxFor(app, { userId, tools: new Set(["list_agents", ...tools]), runId }), "list_agents", {});
        expect(result.isError, result.text).toBe(false);
        expect(result.text).toContain("checks：核对项目 A 材料");
        expect(result.text).toContain("demo-model");
        return result.text;
      };
      const hints = (s: string) => s.split("\n").find(line => line.startsWith("内置角色"))!;
      const tools = ["run_agent", "remember", "generate_wiki", "save_skill"];
      const own = await directory("owner", tools);
      expect(hints(own)).toContain("run_agent 可指定 assistant、researcher");
      expect(hints(own)).not.toContain("reviewer");
      expect(hints(await directory("owner", []))).not.toMatch(/run_agent|remember|generate_wiki|save_skill/);
      const restricted = await directory(member, tools);
      expect(hints(restricted)).not.toContain("save_skill");
      await assignRun(app, job.id, member, true);
      const assigned = await directory("owner", tools, job.id);
      const inFlight = callTool(await ctxFor(app, { runId: job.id, tools: new Set(["list_agents", ...tools]) }), "list_agents", {});
      releaseAssignment(job.id);
      expect((await inFlight).text).toBe(assigned);
      await assignRun(app, job.id, member, false);
      const borrowed = await directory("owner", tools, job.id);
      for (const field of ["private-workspace", "private-search", "sample-tool", "sample-skill"]) {
        expect(own).toContain(field);
        expect(borrowed).toContain(field);
        expect(restricted).not.toContain(field);
        expect(assigned).not.toContain(field);
      }
    } finally { releaseAssignment(job.id); app.db.close(); }
  });

  it("customizes into the library, runs use the copy, reset goes back to the source", async () => {
    const app = await testApp();
    expect(listRoleStates(app).find((r) => r.name === "reviewer")).toMatchObject({ customized: false, sourceChanged: false });
    customizeRole(app, "reviewer");
    const own = roleOverrideText(app, "reviewer")!;
    saveRoleOverride(app, "reviewer", own.replace("你是独立评审者。", "你是独立评审者。评审先报阻塞问题。"));
    expect(loadRole("reviewer", app)).toMatchObject({ customized: true });
    expect(loadRole("reviewer", app).body).toContain("评审先报阻塞问题");
    // Without the app (or after reset) the package version is used.
    expect(loadRole("reviewer").body).not.toContain("评审先报阻塞问题");
    expect(() => saveRoleOverride(app, "reviewer", "没有 frontmatter")).toThrow(/frontmatter/);
    resetRole(app, "reviewer");
    expect(roleState(app, "reviewer").customized).toBe(false);
    expect(loadRole("reviewer", app).body).toBe(loadRole("reviewer").body);
    app.db.close();
  });

  it("merges source changes into the owner's copy, and returns conflicts instead of writing them", async () => {
    const app = await testApp();
    customizeRole(app, "reviewer");
    const source = roleSourceText("reviewer");
    // The owner changed the last paragraph; the copy was taken from an older source whose first
    // body line differed. A clean three-way merge keeps both.
    const lines = source.split("\n");
    const last = lines.length - 2;
    saveRoleOverride(app, "reviewer", lines.map((l, i) => (i === last ? `${l}（本人补充：说明依据）` : l)).join("\n"));
    changeBase(app, "reviewer", (s) => s.replace("你是独立评审者。", "你是评审者。"));
    expect(roleState(app, "reviewer").sourceChanged).toBe(true);
    const clean = mergeRole(app, "reviewer");
    expect(clean.conflicts).toBe(0);
    const merged = roleOverrideText(app, "reviewer")!;
    expect(merged).toContain("你是独立评审者。");
    expect(merged).toContain("（本人补充：说明依据）");
    expect(roleState(app, "reviewer").sourceChanged).toBe(false);

    // Both sides changed the same line: conflict, nothing written.
    saveRoleOverride(app, "reviewer", merged.replace("你是独立评审者。", "你是严格的评审者。"));
    changeBase(app, "reviewer", (s) => s.replace("你是独立评审者。", "你是宽松的评审者。"));
    const before = roleOverrideText(app, "reviewer");
    const conflicted = mergeRole(app, "reviewer");
    expect(conflicted.conflicts).toBeGreaterThan(0);
    expect(conflicted.text).toMatch(/^<{7} 自定义/m);
    expect(roleOverrideText(app, "reviewer")).toBe(before);
    app.db.close();
  });

  it("merges the frontmatter by field, so a copy with a skill and spelled-out tools does not conflict when the source changes its tools", async () => {
    const app = await testApp();
    customizeRole(app, "reviewer");
    const copy = roleOverrideText(app, "reviewer")!;
    const tools = /^tools: \[(.*)\]$/m.exec(copy)![1].split(", ");
    // The copy: a skill attached, the tools rewritten (quoted, one more of its own), and a line of its own in the body.
    saveRoleOverride(app, "reviewer", `${copy.replace(/^tools: .*$/m, `tools: [${[...tools, "notify"].map((t) => JSON.stringify(t)).join(", ")}]\nskills: [ts-review]`)}\n多看一眼测试。\n`);
    // The source it was copied from had one tool fewer: the source has since added it, on the same line.
    changeBase(app, "reviewer", (s) => s.replace(/^tools: \[(.*)\]$/m, (_m, l: string) => `tools: [${l.split(", ").slice(0, -1).join(", ")}]`));
    const r = mergeRole(app, "reviewer");
    expect(r.conflicts).toBe(0);
    const merged = loadRole("reviewer", app);
    expect(merged.skills).toEqual(["ts-review"]);
    expect(merged.tools).toEqual(expect.arrayContaining([...tools, "notify"]));
    expect(roleOverrideText(app, "reviewer")).toContain("多看一眼测试。");
    expect(roleState(app, "reviewer").sourceChanged).toBe(false);

    // Following the source again: the copy's text goes, the skill and the extra tool stay on top.
    const s = followRoleSource(app, "reviewer");
    expect(s).toMatchObject({ customized: false, overlay: { skills: { add: ["ts-review"] }, tools: { add: ["notify"] } } });
    expect(roleOverrideText(app, "reviewer")).toBeNull();
    expect(loadRole("reviewer", app).tools).toContain("notify");
    app.db.close();
  });

  it("teaches a built-in role: its own memories reach its runs, skills attach without copying it", async () => {
    const app = await testApp();
    const main = await ctxFor(app);
    const r = await callTool(main, "remember", { kind: "preference", content: "评审 TypeScript 改动时先看类型是否被 any 绕过。", agent: "reviewer" });
    expect(r.isError).toBe(false);
    // Runs are only told memories the reviewer kept (or the owner wrote).
    await run(app.db, "update memories set review_verdict = 'keep', reviewed_at = datetime('now')");
    await saveSkill(app, { name: "ts-review", description: "TypeScript 评审清单", body: "1. 看 any。" }, "user");
    const s = await callTool(main, "save_skill", { name: "ts-review", description: "TypeScript 评审清单", body: "1. 看 any。\n2. 看 as。", agent: "reviewer" });
    expect(s.text).toMatch(/挂到 reviewer/);
    expect(loadRole("reviewer", app).skills).toEqual(["ts-review"]);
    // Attached on top of the source: no copy that would need merging when the source changes.
    expect(roleOverrideText(app, "reviewer")).toBeNull();
    expect(roleState(app, "reviewer")).toMatchObject({ customized: false, overlay: { skills: { add: ["ts-review"], remove: [] } } });
    // A reviewer run is told its own preference and lists its skill first; another role is not.
    app.baseUrl = "http://127.0.0.1:1";
    const rev = await prepareRun(app, { actor: { role: "reviewer" }, spaceId: "personal", runId: null });
    expect(rev.system).toContain("先看类型是否被 any 绕过");
    expect(rev.system).toMatch(/- ts-review：TypeScript 评审清单/);
    const other = await prepareRun(app, { actor: { role: "tutor" }, spaceId: "personal", runId: null });
    expect(other.system).not.toContain("先看类型是否被 any 绕过");
    // Another role knows the skill by name only.
    expect(other.system).toMatch(/其他技能（用到时 read_skill 读全文）：.*ts-review/);
    expect(other.system).not.toContain("TypeScript 评审清单");
    // Inside a reviewer run, recall sees shared + its own.
    expect((await callTool(await ctxFor(app, { role: "reviewer" }), "recall", {})).text).toMatch(/reviewer 专用/);
    expect((await callTool(await ctxFor(app, { role: "tutor" }), "recall", {})).text).toBe("没有相关记忆。");
    // A spec cannot take a role's name.
    expect(() => saveAgentSpec(app, { name: "reviewer", description: "x", prompt: "y" }, "user")).toThrow(/内置角色/);
    app.db.close();
  });

  it("turns a copy made only to attach a skill into an overlay, so the role follows the source again", async () => {
    const app = await testApp();
    customizeRole(app, "reviewer");
    const copy = roleOverrideText(app, "reviewer")!;
    // What attaching a skill used to do: the whole role copied with one more frontmatter line.
    saveRoleOverride(app, "reviewer", copy.replace(/^---\n/, "---\nskills: [ts-review]\n"));
    expect(roleState(app, "reviewer").customized).toBe(true);
    expect(simplifyRoleCopies(app)).toEqual(["reviewer"]);
    expect(roleOverrideText(app, "reviewer")).toBeNull();
    const role = loadRole("reviewer", app);
    expect(role.skills).toEqual(["ts-review"]);
    expect(role.customized).toBe(false);
    // A copy with its own text stays a copy, and keeps the skill on top.
    saveRoleOverride(app, "reviewer", `${roleSourceText("reviewer")}\n多看一眼测试。\n`);
    expect(simplifyRoleCopies(app)).toEqual([]);
    expect(loadRole("reviewer", app)).toMatchObject({ customized: true, skills: ["ts-review"] });
    app.db.close();
  });

  it("applies or rejects proposed changes; nothing changes before the owner says so", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "code-review", description: "评审代码", prompt: "按约定评审。" }, "user");
    const p1 = await createProposal(app, { target: "code-review", kind: "prompt", title: "先报阻塞问题", reason: "本人两次纠正 msg:m1", content: { prompt: "按约定评审。阻塞问题放在最前面，风格建议放最后。" }, runId: null });
    // The same title refines the pending proposal instead of adding another.
    expect(await createProposal(app, { target: "code-review", kind: "prompt", title: "先报阻塞问题", reason: "又一次", content: { prompt: "按约定评审。阻塞问题放最前，风格建议放最后。" }, runId: null })).toBe(p1);
    expect(readAgentSpec(app, "code-review").prompt).toBe("按约定评审。");
    await applyProposal(app, p1, "owner");
    expect(readAgentSpec(app, "code-review").prompt).toBe("按约定评审。阻塞问题放最前，风格建议放最后。");
    await expect(() => applyProposal(app, p1, "owner")).rejects.toThrow(/处理过/);

    const p2 = await createProposal(app, { target: "reviewer", kind: "skill", title: "Go 评审清单", reason: "评审 Go 改动反复漏 err 检查", content: { name: "go-review", description: "评审 Go 改动", body: "1. 每个 err 都处理了吗。" }, runId: null });
    await applyProposal(app, p2, "owner");
    expect(findSkill(app, "go-review")?.status).toBe("active");
    expect(loadRole("reviewer", app).skills).toContain("go-review");

    const p3 = await createProposal(app, { target: "code-review", kind: "settings", title: "加读会话", reason: "需要读本人原话", content: { add_tools: ["read_conversation"] }, runId: null });
    await rejectProposal(app, p3, "owner");
    expect(readAgentSpec(app, "code-review").tools).not.toContain("read_conversation");
    expect((await profileDetail(app, "code-review")).proposals.map((p) => p.status).sort()).toEqual(["applied", "rejected"]);
    await expect(() => createProposal(app, { target: "ghost", kind: "prompt", title: "x", reason: "", content: { prompt: "x".repeat(30) }, runId: null })).rejects.toThrow(/没有/);
    app.db.close();
  });

  it("gives the coach the profile's runs and what the owner said after each", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "code-review", description: "评审代码", prompt: "按约定评审。" }, "user");
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "code-review：评审改动", input: { spec: "code-review", task: "评审", threadId: t.id } });
    const done = new Date().toISOString();
    await run(app.db, "update runs set status = 'done', finished_at = ?, output = ? where id = ?", done, JSON.stringify({ answer: "没有问题。" }), r.id);
    // The owner corrects it right after.
    await addMessage(app, t.id, "user", "漏了：错误码没有处理，以后评审先看错误处理。", null, {});
    const { runs, task } = await reviewTask(app, "code-review", new Date(Date.now() - 3600_000).toISOString());
    expect(runs).toBe(1);
    expect(task).toContain(r.id);
    expect(task).toContain("以后评审先看错误处理");
    app.db.close();
  });
});

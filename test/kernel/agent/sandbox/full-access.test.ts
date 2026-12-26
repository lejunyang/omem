import { runAccess } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openAcp, pickMode } from "../../../../src/kernel/agent/acp/acp.ts";
import { commandSandboxArgs } from "../../../../src/kernel/agent/backends/catalog.ts";
import type { AgentRequest } from "../../../../src/kernel/agent/types.ts";
import { claudeArgs, codexArgs } from "../../../../src/kernel/agent/backends/cli.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { readAgentSpec, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { getRule, saveRule } from "../../../../src/loops/rules/store.ts";
import { addMember, createUser, OWNER } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";
import { prepareRun, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { aiUsageText } from "../../../../src/kernel/agent/types.ts";
import { roleOverlay, setRoleFullAccess, updateRoleMeta } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";

describe("完全访问", () => {
  it("picks each backend's full-access mode, and the command-line flags of the fallbacks", () => {
    expect(pickMode(["full-access"], ["read-only", "workspace-write", "agent", "agent-full-access"])).toBe("agent-full-access");
    expect(pickMode(["full-access"], ["default", "acceptEdits", "plan", "auto", "bypassPermissions"])).toBe("bypassPermissions");
    expect(pickMode(["full-access"], ["default", "plan", "auto", "bypass_permissions"])).toBe("bypass_permissions");
    expect(pickMode(["full-access"], ["default", "read-only"])).toBeUndefined();
    const cli = agentProfileSchema.parse({ id: "c", transport: "codex-cli", command: "codex" });
    expect(codexArgs(cli, { cwd: ".", prompt: "", fullAccess: true })).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(codexArgs(cli, { cwd: ".", prompt: "", fullAccess: true })).not.toContain("--sandbox");
    expect(codexArgs(cli, { cwd: ".", prompt: "" })).toContain("read-only");
    const claude = agentProfileSchema.parse({ id: "k", transport: "claude-cli", command: "claude" });
    expect(claudeArgs(claude, { cwd: ".", prompt: "", fullAccess: true }).join(" ")).toContain("--permission-mode bypassPermissions");
  });

  it("原生 CLI 只给外层沙箱已授权的工作目录、草稿和产物，不把登录或只读挂载给它", () => {
    const cli = agentProfileSchema.parse({ id: "example", source: "codex", transport: "codex-cli", command: "codex" });
    const work = { rw: ["/work", "/work/aux a", "/work", "/", "/dir/..", "relative"], ro: ["/read"], runDirs: { runDir: "/scratch", artifactDir: "/output" } };
    const ownSandbox = { runDir: "/scratch", artifactDir: "/output", readOnly: false, plan: { rw: ["/login"], work } } as AgentRequest["ownSandbox"];
    const req = { cwd: "/work", prompt: "", ownSandbox, allowWrites: true };
    const args = codexArgs(cli, req);
    const added = args.flatMap((a, i) => a === "--add-dir" ? [args[i + 1]] : []);
    expect(added).toEqual(["/work/aux a", "/scratch", "/output"]);
    const noInbox = { ...ownSandbox!, plan: { ...ownSandbox!.plan, work: { ...work, runDirs: { runDir: "/scratch" } } } };
    expect(codexArgs(cli, { ...req, ownSandbox: noInbox, env: { OMEM_ARTIFACTS: "/output" } })).not.toContain("/output");
    expect(codexArgs(cli, { ...req, fullAccess: true })).not.toContain("--add-dir");
    expect(codexArgs(cli, { ...req, allowWrites: false })).not.toContain("--add-dir");
    expect(codexArgs(cli, { ...req, ownSandbox: { ...ownSandbox!, readOnly: true } })).not.toContain("--add-dir");
    const plain = { ...req, ownSandbox: undefined, workspace: work };
    expect(codexArgs(cli, plain)).not.toContain("--add-dir");
    const member = { ...cli, ownAccount: { home: "/account" } };
    expect(codexArgs(member, plain)).toContain("/work/aux a");
    expect(codexArgs(member, plain)).not.toContain("/output");
    expect(codexArgs(member, { ...plain, env: { OMEM_ARTIFACTS: "/member-inbox" } })).toContain("/member-inbox");
    const sandboxArgs = commandSandboxArgs(cli, [...work.rw, "/scratch", "/output"]);
    expect(sandboxArgs).toContain('sandbox_mode="workspace-write"');
    expect(sandboxArgs).toContain('sandbox_workspace_write.writable_roots=["/work","/work/aux a","/scratch","/output"]');
    expect(commandSandboxArgs({ ...cli, command: "codex-acp", transport: "acp" }, work.rw)).toBeUndefined();
  });

  it("an ACP session switches to that mode, or says the backend has none", async () => {
    const legacy = agentProfileSchema.parse({ id: "legacy", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1" } });
    const status: string[] = [];
    const h = await openAcp(legacy, { cwd: process.cwd(), modes: ["read-only", "default"], fullAccess: true }, (e) => { if (e.type === "status") status.push(e.text); });
    const r = await h.prompt("hi", () => {});
    h.close();
    expect(JSON.parse(r.text)).toMatchObject({ mode: "yolo" });
    expect(status.join("\n")).toContain("完全访问：yolo");
    const plain = agentProfileSchema.parse({ id: "plain", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } });
    const none: string[] = [];
    const h2 = await openAcp(plain, { cwd: process.cwd(), modes: ["read-only"], fullAccess: true }, (e) => { if (e.type === "status") none.push(e.text); });
    h2.close();
    expect(none.join("\n")).toContain("没有完全访问模式");
  });

  it("only the owner turns it on, for a rule or a profile; an agent's edit keeps the owner's choice", async () => {
    const app = await testApp();
    try {
      const rule = { name: "报警", description: "报警交给助手排查", enabled: true, conditions: { field: "chat.name", op: "contains", value: "报警" }, judge: "code", actions: [{ type: "agent", spec: "assistant", task: "排查", reply: "none", fullAccess: true }] } as never;
      await expect(() => saveRule(app, rule, "agent")).rejects.toThrow(/只能由本人/);
      const saved = await saveRule(app, rule, "user", OWNER);
      const edited = await saveRule(app, { ...(rule as object), id: saved.id, actions: [{ type: "agent", spec: "assistant", task: "排查得更细", reply: "none" }] } as never, "agent");
      expect(edited.actions[0]).toMatchObject({ task: "排查得更细", fullAccess: true });
      await expect(() => saveRule(app, { ...(rule as object), id: saved.id, actions: [{ type: "agent", spec: "other", task: "x", reply: "none", fullAccess: true }] } as never, "agent")).rejects.toThrow(/只能由本人/);
      expect((await getRule(app, saved.id)).actions[0]).toMatchObject({ fullAccess: true });

      saveAgentSpec(app, { name: "investigator-x", description: "排查", prompt: "自己排查", fullAccess: true }, "agent");
      expect(readAgentSpec(app, "investigator-x").fullAccess).toBe(false);
      saveAgentSpec(app, { name: "investigator-x", fullAccess: true }, "user");
      saveAgentSpec(app, { name: "investigator-x", description: "排查报警", fullAccess: false }, "agent");
      expect(readAgentSpec(app, "investigator-x")).toMatchObject({ description: "排查报警", fullAccess: true });
    } finally { app.db.close(); }
  });

  it("a built-in role's switch covers the owner's own runs; guests follow the guest setting", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    try {
      const prep = async (input: Partial<Parameters<typeof prepareRun>[1]> = {}) => (await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: null, ...input } as never)).fullAccess;
      expect(await prep()).toBe(false);
      setRoleFullAccess(app, "assistant", true);
      expect(await prep()).toBe(true);
      const { addMember, createUser, personalSpaceId } = await import("../../../../src/core/users.ts");
      await createSpace(app, { id: "project", name: "项目 A" });
      await createUser(app, { id: "colleague", name: "小王" });
      await addMember(app, "project", "colleague");
      expect(await prep({ userId: "colleague", spaceId: "project" })).toBe(false);
      expect(await prep({ userId: "colleague", spaceId: personalSpaceId("colleague") })).toBe(false);
      // A rule's switch (or the guest setting) decides for its own runs.
      expect(await prep({ fullAccess: false })).toBe(false);
      expect(await prep({ reviewCheck: true })).toBe(false);
      // Changing the role's tools keeps the switch.
      updateRoleMeta(app, "assistant", (m) => ({ ...m, tools: [...m.tools, "list_runs"] }), "user");
      expect(roleOverlay(app, "assistant").fullAccess).toBe(true);
      expect(() => setRoleFullAccess(app, "guest", true)).toThrow(/访客提问/);
      expect((await prepareRun(app, { actor: { role: "guest" }, spaceId: "personal", runId: null })).fullAccess).toBe(false);
      expect((await prepareRun(app, { actor: { role: "guest" }, spaceId: "personal", runId: null, fullAccess: true })).fullAccess).toBe(true);
      setRoleFullAccess(app, "assistant", false);
      expect(await prep()).toBe(false);
    } finally { app.db.close(); }
  });
});

it("covers backend mode and ACP writes for every role, sandbox and global selection", () => {
  // Per-role, sandboxed, all. Each column covers outside then inside.
  for (const [role, owner, guest, writes, expected] of [
    ["coder", true, false, true, [false, false, false, true, true, true]],
    ["review", true, false, false, [false, false, false, true, false, false]],
    ["guest", false, true, false, [false, false, false, true, false, false]],
    ["member", false, false, true, [false, false, false, false, false, false]],
  ] as const) {
    let i = 0;
    for (const mode of ["per-role", "sandboxed", "all"] as const) for (const boxed of [false, true]) {
      const force = expected[i++];
      const run = { owner, guest, box: boxed ? { readOnly: !writes } : undefined, allowWrites: writes };
      const doubaoPermission = writes || force ? "always_allow" : "ask_risky";
      expect(runAccess(mode, run), role).toEqual({ doubaoPermission, fullAccess: force, acpWritable: writes });
      const fullDoubao = writes || force || (owner && !guest) ? "always_allow" : "ask_risky";
      expect(runAccess(mode, { ...run, legacyFull: true })).toEqual({ doubaoPermission: fullDoubao, fullAccess: true, acpWritable: !boxed || writes });
    }
  }
});

it("uses the prepared global mode on an unboxed fake ACP", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1" } });
  try {
    for (const mode of ["per-role", "sandboxed", "all"] as const) {
      app.config.agents.fullAccess = mode;
      const prep = await prepareRun(app, { actor: { role: "coder" }, profile, spaceId: "personal", runId: null });
      const handle = await openAcp(profile, { cwd: process.cwd(), modes: prep.modes, fullAccess: prep.fullAccess, acpWritable: prep.acpWritable });
      try {
        const res = await handle.prompt("check", () => {});
        expect(JSON.parse(res.text).mode).toBe(mode === "all" ? "yolo" : "autoEdit");
      } finally { handle.close(); }
    }
  } finally { app.db.close(); }
});


it("enables only the selected ACP backend's mode for writable owner/member runs", async () => {
  const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
  const profile = agentProfileSchema.parse({ id: "alias", source: "sample", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1" } });
  type Input = Partial<Parameters<typeof prepareRun>[1]>;
  try {
    await createSpace(app, { id: "project", name: "项目 A" });
    await createUser(app, { id: "member", name: "小林" }); await addMember(app, "project", "member");
    const cases: [Input, boolean][] = [
      [{}, true],
      [{ userId: "member", spaceId: "project" }, true],
      [{ actor: { role: "summarizer" } }, false],
      [{ actor: { role: "guest" } }, false],
      [{ guestTurn: true }, false],
      [{ shadow: { parentRunId: null } }, false],
      [{ replay: { view: {}, tools: [] } }, false],
      [{ reviewCheck: true }, false],
      [{ reviewLead: true }, false],
      [{ investigationTools: [] }, false],
      [{ itemTakeoverRead: true }, false],
      [{ boardAccess: "read" }, false],
      [{ profile: { ...profile, source: "other" } }, false],
      [{ profile: { ...profile, transport: "codex-cli" } }, false],
    ];
    for (const [input, expected] of cases) {
      const prep = () => prepareRun(app, { actor: { role: "coder" }, profile, spaceId: "personal", runId: null, ...input });
      app.config.agents.backendFullAccess = [];
      const before = await prep();
      app.config.agents.backendFullAccess = ["sample"];
      const after = await prep();
      try {
        expect(before.fullAccess).toBe(false);
        expect(after.fullAccess, JSON.stringify(input)).toBe(expected);
        expect(after.backendFull).toBe(expected);
        expect(after.acpWritable).toBe(before.acpWritable);
        expect(after.allowWrites).toBe(before.allowWrites);
        expect(after.doubaoPermission).toBe(before.doubaoPermission);
        expect(after.tools).toEqual(before.tools);
        expect(after.workspace).toEqual(before.workspace);
        expect(after.isolation.box?.readOnly).toBe(before.isolation.box?.readOnly);
        const context = async (token: string) => {
          const c = (await toolContextForToken(app, token))!;
          return { spaces: c.spaces, writable: c.writable, tools: c.tools, shadow: c.shadow, userId: c.userId };
        };
        expect(await context(after.token)).toEqual(await context(before.token));
      } finally { await revokeToolToken(before.token); await revokeToolToken(after.token); }
    }
    const prepared = await prepareRun(app, { actor: { role: "coder" }, profile, spaceId: "personal", runId: null });
    const handle = await openAcp(profile, { cwd: process.cwd(), modes: prepared.modes, fullAccess: prepared.fullAccess, acpWritable: prepared.acpWritable });
    try {
      expect(JSON.parse((await handle.prompt("check", () => {})).text).mode).toBe("yolo");
      expect(await aiUsageText(profile, prepared.fullAccess ? "完全访问" : undefined)).toContain("完全访问");
    } finally { handle.close(); await revokeToolToken(prepared.token); }
  } finally { app.db.close(); }
});

it("uses permission config options only for the backend setting, preserving legacy role modes", async () => {
  const profile = agentProfileSchema.parse({ id: "config-mode", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_CONFIG_MODE: "1" } });
  for (const [fullAccess, backendFull] of [[false, false], [true, false], [true, true]]) {
    const handle = await openAcp(profile, { cwd: process.cwd(), modes: ["read-only"], fullAccess, backendFull });
    try {
      const result = JSON.parse((await handle.prompt("check", () => {})).text);
      expect(result.mode).toBe(backendFull ? "bypass_permissions" : "default");
    } finally { handle.close(); }
  }
});

it("keeps session modes for roles and falls back to them when config options have no full access", async () => {
  const profile = agentProfileSchema.parse({ id: "both-modes", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_CONFIG_MODE: "1", FAKE_CONFIG_WITH_MODES: "1" } });
  for (const [fullAccess, backendFull, noFull, expected] of [[false, false, false, "read-only"], [true, false, false, "yolo"], [true, true, false, "bypass_permissions"], [true, true, true, "yolo"]] as const) {
    const handle = await openAcp({ ...profile, env: { ...profile.env, ...(noFull ? { FAKE_CONFIG_NO_FULL: "1" } : {}) } }, { cwd: process.cwd(), modes: ["read-only"], fullAccess, backendFull });
    try { expect(JSON.parse((await handle.prompt("check", () => {})).text).mode).toBe(expected); }
    finally { handle.close(); }
  }
});

it.each(["coder", "summarizer", "guest"] as const)("preserves config-only modes outside backend full access for %s", async role => {
  const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
  const profile = agentProfileSchema.parse({ id: "config-mode", source: "sample", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_CONFIG_MODE: "1" } });
  app.config.agents.profiles = [profile]; app.config.agents.default = profile.id;
  try {
    for (const enabled of [false, true]) {
      app.config.agents.backendFullAccess = enabled ? ["sample"] : [];
      const result = await runRole(app, { role, spaceId: "personal", runId: null, task: "check" });
      expect(JSON.parse(result.text).mode).toBe(enabled && role === "coder" ? "bypass_permissions" : "default");
    }
  } finally { app.db.close(); }
});

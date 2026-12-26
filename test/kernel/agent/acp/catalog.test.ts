import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openAcp, pickMode } from "../../../../src/kernel/agent/acp/acp.ts";
import { accountOnlyCatalog, acpCatalog, extraWritableArgs, launchSwitches, npxProfile, ownMemoryOff, platformKey, registryOptions, type RegistryAgent } from "../../../../src/kernel/agent/backends/catalog.ts";
import { agentProfileSchema, builtinProfiles, allProfiles, configSchema } from "../../../../src/core/config.ts";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { testApp } from "../../../helpers.ts";
import { codexArgs } from "../../../../src/kernel/agent/backends/cli.ts";

describe("ACP agent catalog", () => {
  it("a saved backend running a built-in entry's program takes its place and shares its source", () => {
    const saved = { id: "antigravity-acp", name: "Google Antigravity (ACP)", transport: "acp", command: "/home/u/.local/bin/agy", args: ["acp"], model: "gemini-x" };
    const config = configSchema.parse({ agents: { profiles: [saved] } });
    const ids = allProfiles(config).map(p => p.id);
    expect(ids).toContain("antigravity-acp");
    expect(ids).not.toContain("antigravity");
    expect(allProfiles(config).find(p => p.id === "antigravity-acp")).toMatchObject({ source: "antigravity", model: "gemini-x" });
    // The built-in id in use, its own environment, or a program omem downloaded from the registry: both stay.
    for (const c of [
      { agents: { profiles: [saved], roles: { assistant: "antigravity" } } },
      { agents: { profiles: [{ ...saved, env: { HOME: "/tmp/other" } }] } },
      { agents: { profiles: [{ ...saved, command: "/home/u/.omem/agents/antigravity-acp/1.0.0/agy" }] } },
    ]) expect(allProfiles(configSchema.parse(c)).map(p => p.id)).toEqual(expect.arrayContaining(["antigravity", "antigravity-acp"]));
  });

  it("turns off the agents' own memory for TraeX and Claude Code, whichever way they run", () => {
    expect(ownMemoryOff({ id: "traex", command: "traex" }).args).toEqual(["-c", "features.memories=false"]);
    expect(ownMemoryOff({ id: "traex-cli", source: "traex", command: "traex" }).args).toEqual(["-c", "features.memories=false"]);
    expect(ownMemoryOff({ id: "claude", command: "claude-agent-acp" }).env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(ownMemoryOff({ id: "claude-cli", source: "claude", command: "claude" }).env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(ownMemoryOff({ id: "gemini", command: "gemini" })).toEqual({ args: [], env: {} });
  });

  it("keeps Claude Code's work inside the turn: no background commands, at launch with the memory switch", () => {
    for (const p of [{ id: "claude", command: "claude-agent-acp" }, { id: "claude-cli", source: "claude", command: "claude" }])
      expect(launchSwitches(p).env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(launchSwitches({ id: "traex", command: "traex" })).toEqual({ args: ["-c", "features.memories=false"], env: {} });
  });

  it("TraeX 自己的沙箱也能写 omem 让这一轮写的目录：一个继承 :workspace 的权限档案设为默认", () => {
    const args = extraWritableArgs({ id: "traex", command: "traex" }, ["/work/scratch", undefined, "/work/scratch", "relative", "/", "/data/a\"b"]);
    expect(args).toEqual(["-c", 'default_permissions="omem"', "-c", 'permissions.omem.extends=":workspace"',
      "-c", 'permissions.omem.filesystem={"/work/scratch"="write","/data/a\\"b"="write"}']);
    expect(extraWritableArgs({ id: "traex", command: "traex" }, [])).toEqual([]);
    // Agents that do not declare how: nothing.
    expect(extraWritableArgs({ id: "claude", command: "claude-agent-acp" }, ["/work/scratch"])).toEqual([]);
  });

  it("builtin profiles are valid and unique", () => {
    const ids = builtinProfiles.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of builtinProfiles) expect(agentProfileSchema.parse(p)).toMatchObject({ id: p.id, command: p.command });
    expect(ids.slice(0, 3)).toEqual(["codex", "traex", "claude"]);
    expect(ids).toEqual(expect.arrayContaining(["gemini", "antigravity", "copilot", "qwen", "cursor", "opencode", "goose", "kimi", "codebuddy", "droid"]));
    expect(builtinProfiles.find(p => p.id === "antigravity")).toMatchObject({ transport: "acp", command: "agy", args: ["acp"] });
    expect(acpCatalog.length).toBeGreaterThan(20);
  });

  it("declares the writable state of every built-in local backend", () => {
    for (const entry of [...acpCatalog, ...accountOnlyCatalog]) {
      expect(entry.statePaths ?? entry.sessionHistory?.root, entry.id).toBeDefined();
    }
  });

  it.skipIf(process.platform !== "linux").each([
    ["antigravity", "XDG_CONFIG_HOME", "antigravity"],
    ["grok", "GROK_HOME", "sessions"],
  ])("%s mounts its state without granting the entire parent", async (id, variable, subdir) => {
    const app = await testApp();
    const root = mkdtempSync(join(tmpdir(), "backend-layout-"));
    setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
    try {
      app.config.agents.ownSandbox.mode = "require";
      const cwd = join(app.home, "workspaces", "sample");
      mkdirSync(cwd, { recursive: true });
      const backend = builtinProfiles.find(p => p.id === id)!;
      const profile = { ...backend, env: { [variable]: root } };
      const plan = (await ownRun(app, profile, cwd, true)).box!.plan;
      expect(plan.rw).toContain(join(root, subdir));
      expect(plan.rw).not.toContain(root);
    } finally {
      setSandboxSupportForTests(undefined);
      rmSync(root, { recursive: true, force: true });
      app.db.close();
      rmSync(app.home, { recursive: true, force: true });
    }
  });

  it("npx profile and registry options", () => {
    const gemini = acpCatalog.find((e) => e.id === "gemini")!;
    expect(npxProfile(gemini)).toMatchObject({ command: "npx", args: ["-y", "@google/gemini-cli", "--acp"] });
    const agent: RegistryAgent = {
      id: "x",
      name: "X",
      version: "1.0.0",
      distribution: {
        npx: { package: "x-acp@1.0.0", args: ["acp"], env: { A: "1" } },
        binary: { [platformKey()]: { archive: "https://example.com/x.tar.gz", cmd: "./x", args: ["acp"] }, "plan9-mips": { archive: "", cmd: "" } },
      },
    };
    const opts = registryOptions(agent);
    expect(opts.map((o) => o.kind).sort()).toEqual(["binary", "npx"]);
    const npx = opts.find((o) => o.kind === "npx")!;
    expect(npx.kind === "npx" && npx.profile).toMatchObject({ id: "x", command: "npx", args: ["-y", "x-acp@1.0.0", "acp"], env: { A: "1" } });
    expect(registryOptions(agent, "plan9-x").map((o) => o.kind)).toEqual(["npx"]);
    expect(platformKey("win32", "x64")).toBe("windows-x86_64");
    expect(platformKey("darwin", "arm64")).toBe("darwin-aarch64");
  });

  it("keeps saved ACP launch arguments while supplying catalog cleanup, and offers ephemeral exec", () => {
    const config = configSchema.parse({ agents: { profiles: [{ id: "traex", command: "traex", transport: "acp", args: ["acp", "serve", "-c", "model=custom"] }] } });
    expect(allProfiles(config).find(p => p.id === "traex")).toMatchObject({ args: ["acp", "serve", "-c", "model=custom"], archiveArgs: ["archive"] });
    config.agents.profiles[0].archiveArgs = [];
    expect(allProfiles(config).find(p => p.id === "traex")?.archiveArgs).toEqual([]);
    const cli = builtinProfiles.find(p => p.id === "traex-cli")!;
    expect(cli.command).toBe("traex");
    expect(codexArgs(cli, { cwd: ".", prompt: "" })).toContain("--ephemeral");
    expect(codexArgs(cli, { cwd: ".", prompt: "", persistSession: true })).not.toContain("--ephemeral");
  });

  it("maps role modes onto agent-specific mode ids", () => {
    expect(pickMode(["acceptEdits", "auto", "default"], ["default", "autoEdit", "yolo"])).toBe("autoEdit");
    expect(pickMode(["read-only", "default", "plan"], ["code", "architect", "ask"])).toBe("ask");
    expect(pickMode(["read-only", "default", "plan"], ["build", "plan"])).toBe("plan");
    expect(pickMode(["acceptEdits"], ["x"])).toBeUndefined();
  });

  it("sets model through legacy session/set_model and aliased mode", async () => {
    const profile = agentProfileSchema.parse({ id: "legacy", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1" }, model: "m2" });
    const probe = await openAcp(profile, { cwd: process.cwd(), probe: true }, () => {});
    expect(probe.probe?.options).toContainEqual({ id: "model", category: "model", current: "m1", values: ["m1", "m2"] });
    const h = await openAcp(profile, { cwd: process.cwd(), modes: ["acceptEdits", "auto", "default"] }, () => {});
    const r = await h.prompt("hi", () => {});
    h.close();
    expect(JSON.parse(r.text)).toMatchObject({ model: "m2", mode: "autoEdit" });
  });
});

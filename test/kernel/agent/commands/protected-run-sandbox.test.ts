import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { runCli } from "../../../../src/kernel/agent/backends/cli.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();

it.skipIf(!support.ok)("沙箱里的运行：run_protected_command 交给本轮的执行器，用登记的登录，stdin、退出码和规则拒绝照旧 " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "protected-run-sandbox-"));
  const home = join(root, "account"), cwd = join(root, "work"), bin = join(home, "bin"), tools = join(root, "tools");
  for (const dir of [join(home, ".fixture"), cwd, bin, tools]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".fixture", "value"), "ready");
  writeFileSync(join(bin, "samplecli"), '#!/bin/sh\ntest "$SAMPLE_TOKEN" = fixture || exit 4\ncat "$HOME/.fixture/value" || exit 2\nprintf "\\n"\nread line\nprintf "%s" "$line" >&2\nexit 17\n', { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  vi.stubEnv("SAMPLE_TOKEN", "fixture");
  const absent = "standalone-fixture", suite = "suite-fixture";
  // A program that only the model's terminal can see, not the service's executor.
  writeFileSync(join(cwd, absent), "#!/bin/sh\necho wrong-path\n", { mode: 0o755 });
  writeFileSync(join(cwd, "samplecli"), "#!/bin/sh\necho wrong-program\n", { mode: 0o755 });
  symlinkSync(process.execPath, join(tools, "fixture-backend"));
  writeFileSync(join(bin, "fixture-backend"), "#!/bin/sh\nexit 88\n", { mode: 0o755 });
  writeFileSync(join(bin, suite), "#!/bin/sh\necho suite-ran\n", { mode: 0o755 });
  const drop = await registerCredential("fixture", {
    id: "account", name: "示例账号", async login() { return { user: "sample" }; },
    provides: { commands: [{ name: absent }, { name: suite, subcommand: ["project"] }] },
  }, () => ({}), app);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "fixture-backend", args: [resolve("test/fake-acp-agent.ts")],
    env: { PATH: ".::" + tools + ":" + cwd + ":" + process.env.PATH, FAKE_MODE: "echo" }, account: { dirs: [".backend"], owns: [".backend"] } });
  app.config.agents.profiles = [profile];
  app.config.security.protectedCommands = [{ name: "samplecli", state: [".fixture"], loginEnv: ["SAMPLE_TOKEN"] }];
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  app.config.agents.ownSandbox.mode = "require";
  const runId = (await createRun(app, { userId: "owner", kind: "code", title: "示例" })).id;
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId, profile, cwd });
  const ctx = async () => ({ ...(await toolContextForToken(app, prep.token))!, tools: new Set(["run_protected_command"]) });
  try {
    expect(prep.isolation.box).toBeDefined();
    expect(prep.mcp.env?.PATH?.split(":").slice(0, 4)).toEqual([prep.mcp.env?.OMEM_COMMAND_GATE, join(app.home, "bin"), tools, cwd]);
    expect(prep.mcp.env).not.toHaveProperty("FAKE_MODE");
    expect(prep.profile.env.FAKE_MODE).toBe("echo");
    expect(prep.profile.env.PATH?.split(":")[0]).toBe(tools);
    // Made when the agent starts (spawn.ts); exercise the tool before opening the ACP turn.
    if (prep.isolation.box?.runDir) mkdirSync(prep.isolation.box.runDir, { recursive: true });
    const help = suite + " project --help";
    expect(prep.system).toContain(help);
    const missing = await callTool(await ctx(), "run_protected_command", { command: absent, args: ["query", "private-arg"], cwd });
    expect(missing.text).toContain(help);
    expect(missing.text).not.toMatch(/wrong-path|suite-ran|private-arg/);
    expect(missing.text).not.toContain(bin);
    const report = await callTool({ ...await ctx(), tools: new Set(["report_command_trouble", "run_protected_command"]) },
      "report_command_trouble", { command: absent, args: ["query", "private-arg"], kind: "missing_tool", why: "未安装" });
    expect(report.text).toContain(help);
    const out = await callTool(await ctx(), "run_protected_command", { command: "samplecli", args: [], stdin: "from stdin\n", cwd });
    expect(out.text, out.text).toMatch(/^退出码 17/);
    expect(out.text).toContain("stdout：\nready");
    expect(out.text).toContain("from stdin");
    app.config.security.operationRules = [{ id: "sample-deny", enabled: true, revision: 1, action: "deny", title: "示例拒绝", match: { kind: "command", executable: "samplecli" } }];
    const denied = await callTool(await ctx(), "run_protected_command", { command: "samplecli", args: [], cwd });
    expect(denied.text).toMatch(/^退出码 126/);
    expect(denied.text).toContain("示例拒绝");
    app.config.security.operationRules[0]!.match = { kind: "command", executable: absent };
    const refused = await callTool(await ctx(), "run_protected_command", { command: absent, args: [], cwd });
    expect(refused.text).toContain("示例拒绝");
    expect(refused.text).not.toContain(help);
    // The suite's help can itself be out of scope. Re-evaluate for a running agent as well.
    app.config.security.operationRules[0]!.match = { kind: "command", executable: suite, subcommand: ["project"] };
    const hidden = await callTool(await ctx(), "run_protected_command", { command: absent, args: [], cwd });
    expect(hidden.text).not.toContain(suite);
    const acp = await runAcp(prep.profile, { app, cwd, runId, mcp: prep.mcp, prompt: "fixture-acp",
      ownSandbox: prep.isolation.box, workspace: prep.workspace }, () => {});
    expect(acp.text).toContain("fixture-acp");
    const cli = { ...profile, transport: "codex-cli" as const, args: [resolve("test/fake-codex-cli.ts")] };
    const restricted = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId, profile: cli, cwd });
    try {
      expect(restricted.system).not.toContain(suite);
      const reply = await runCli(restricted.profile, { app, cwd, runId, mcp: restricted.mcp, prompt: "fixture-cli",
        ownSandbox: restricted.isolation.box, workspace: restricted.workspace }, () => {});
      expect(reply.text).toContain("ok");
    }
    finally { await revokeToolToken(restricted.token); }
  } finally {
    drop();
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

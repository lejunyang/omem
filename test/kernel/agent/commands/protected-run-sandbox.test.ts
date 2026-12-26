import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();

it.skipIf(!support.ok)("沙箱里的运行：run_protected_command 交给本轮的执行器，用登记的登录，stdin、退出码和规则拒绝照旧 " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "protected-run-sandbox-"));
  const home = join(root, "account"), cwd = join(root, "work"), bin = join(home, "bin");
  for (const dir of [join(home, ".fixture"), cwd, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".fixture", "value"), "ready");
  writeFileSync(join(bin, "samplecli"), '#!/bin/sh\ntest "$SAMPLE_TOKEN" = fixture || exit 4\ncat "$HOME/.fixture/value" || exit 2\nprintf "\\n"\nread line\nprintf "%s" "$line" >&2\nexit 17\n', { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  vi.stubEnv("SAMPLE_TOKEN", "fixture");
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh", account: { dirs: [".backend"], owns: [".backend"] } });
  app.config.agents.profiles = [profile];
  app.config.security.protectedCommands = [{ name: "samplecli", state: [".fixture"], loginEnv: ["SAMPLE_TOKEN"] }];
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  app.config.agents.ownSandbox.mode = "require";
  const runId = (await createRun(app, { userId: "owner", kind: "code", title: "示例" })).id;
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId, profile, cwd });
  const ctx = async () => ({ ...(await toolContextForToken(app, prep.token))!, tools: new Set(["run_protected_command"]) });
  try {
    expect(prep.isolation.box).toBeDefined();
    // Made when the agent starts (spawn.ts); this test runs the tool without one.
    if (prep.isolation.box?.runDir) mkdirSync(prep.isolation.box.runDir, { recursive: true });
    const out = await callTool(await ctx(), "run_protected_command", { command: "samplecli", args: [], stdin: "from stdin\n", cwd });
    expect(out.text, out.text).toMatch(/^退出码 17/);
    expect(out.text).toContain("stdout：\nready");
    expect(out.text).toContain("from stdin");
    app.config.security.operationRules = [{ id: "sample-deny", enabled: true, revision: 1, action: "deny", title: "示例拒绝", match: { kind: "command", executable: "samplecli" } }];
    const denied = await callTool(await ctx(), "run_protected_command", { command: "samplecli", args: [], cwd });
    expect(denied.text).toMatch(/^退出码 126/);
    expect(denied.text).toContain("示例拒绝");
  } finally {
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

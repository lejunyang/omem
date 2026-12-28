import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { localAccount, ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { newConformanceScratch, realConformanceDeps } from "../../../../src/kernel/agent/sandbox/sandbox-conformance.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();
it.skipIf(!support.ok).each([false, true])("执行器与同轮 Agent 使用相同的草稿、产物目录（成员=%s）", async member => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "executor-dirs-"));
  const home = join(root, "owner"), cwd = join(root, "work"), bin = join(root, "bin");
  for (const dir of [home, cwd, bin]) mkdirSync(dir);
  writeFileSync(join(bin, "acme"), '#!/bin/sh -e\nprintf draft > "$OMEM_RUN_DIR/from-executor"\nprintf artifact > "$OMEM_ARTIFACTS/from-executor"\nprintf "%s\\n%s\\n%s" "$OMEM_RUN_DIR" "$OMEM_ARTIFACTS" "$PWD"\n', { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("PATH", bin + ":" + process.env.PATH); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off");
  app.config.security.protectedCommands = [{ name: "acme", state: [], loginEnv: [] }];
  app.config.agents.ownSandbox.mode = "require";
  const user = member ? (await createUser(app, { id: "member", name: "示例成员", role: "member" })).id : OWNER;
  if (member) await ensureAccountHome(app, user);
  const base = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const account = member ? await localAccount(app, user, base.id) : undefined;
  const profile = { ...base, ownAccount: account };
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: personalSpaceId(user), title: "示例" })).id;
  // The service may have reached its data directory through a linked home.
  const data = member ? join(root, "linked") : app.home;
  if (member) symlinkSync(app.home, data, "dir");
  const inbox = join(data, "artifacts", "inbox", runId);
  mkdirSync(inbox, { recursive: true });
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: personalSpaceId(user), userId: user, runId, profile, cwd, inbox });
  try {
    const child = launch("/bin/sh", ["-ec", 'cd "$OMEM_RUN_DIR"; acme; test "$(cat "$OMEM_RUN_DIR/from-executor")" = draft; test "$(cat "$OMEM_ARTIFACTS/from-executor")" = artifact'],
      { cwd, ownSandbox: prep.isolation.box, sandbox: account, workspace: prep.workspace, env: prep.mcp.env });
    child.stdin.end();
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
    expect((await once(child, "close"))[0], stderr).toBe(0);
    const scratch = join(app.runsDir, runId, "scratch");
    expect(stdout).toBe(`${scratch}\n${join(app.home, "artifacts", "inbox", runId)}\n${scratch}`);
    expect(readFileSync(join(scratch, "from-executor"), "utf8")).toBe("draft");
    expect(readFileSync(join(inbox, "from-executor"), "utf8")).toBe("artifact");
  } finally {
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

it.skipIf(!support.ok)("真实兼容矩阵的执行器必须检查运行目录和产物目录，两项均通过", async () => {
  const app = await testApp(), home = mkdtempSync(join(tmpdir(), "executor-conformance-"));
  vi.stubEnv("HOME", home);
  const scratch = newConformanceScratch();
  const opened = await realConformanceDeps.open(app, "executor", scratch, 1);
  try {
    expect("skipped" in opened).toBe(false);
    if ("skipped" in opened) throw new Error(opened.skipped);
    expect(opened.view.required).toEqual(["run-dir", "artifacts"]);
    const results = await opened.run(["run-dir", "artifacts"], opened.view);
    expect(results.map(result => [result.id, result.status])).toEqual([["run-dir", "ok"], ["artifacts", "ok"]]);
  } finally {
    if ("cleanup" in opened) opened.cleanup?.();
    app.db.close(); vi.unstubAllEnvs(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import type { CommandOutcomeCall, CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { myCredentials, registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { gatePaths, remoteOnlyGit, syncCommandGate } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { personalSpaceId } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";

/**
 * A credential plugin that logs git in to one host declares only git's remote subcommands: those calls go
 * through omem as before (the executor, operation rules) and their outcome reaches the plugin, while local git
 * keeps running on the spot.
 */
const REMOTE = ["clone", "fetch", "pull", "push", "ls-remote"];
const drops: (() => void)[] = [];
afterEach(() => { for (const d of drops.splice(0)) d(); vi.unstubAllEnvs(); });
const login = async () => ({ user: "demo" });

it("只登记 git 的远端子命令：远端调用归这份凭据，本地的不归，垫片里本地 git 照旧当场运行", async () => {
  const app = await testApp();
  const outcome = () => null;
  drops.push(await registerCredential("fixture", { id: "git", name: "示例 Git", login,
    provides: { commands: REMOTE.map(word => ({ name: "git", subcommand: [word], outcome })) } }, () => ({}), app));
  for (const args of [["push"], ["-C", "repo", "fetch", "origin"], ["-c", "http.extraHeader=x", "clone", "https://code.example.test/a/b"], ["--no-pager", "pull"], ["ls-remote", "origin"]])
    expect(credentialCommand("git", args)?.method.kind, args.join(" ")).toBe("fixture:git");
  for (const args of [["status"], ["commit", "-m", "push"], ["-C", "repo", "log"], ["remote", "-v"], []])
    expect(credentialCommand("git", args), args.join(" ")).toBeUndefined();
  // The account page lists each one with its subcommand, not five times “git”.
  expect((await myCredentials(app, "owner")).credentials.find(c => c.kind === "fixture:git")?.commands).toEqual(REMOTE.map(w => `git ${w}`));
  expect(remoteOnlyGit({ subcommand: ["push"] })).toBe(true);
  expect(remoteOnlyGit({ subcommand: ["archive"] })).toBe(true);
  expect(remoteOnlyGit({})).toBe(false);
  expect(remoteOnlyGit({ subcommand: ["commit"] })).toBe(false);
  expect(remoteOnlyGit({ subcommand: ["push"], judge: () => null })).toBe(false);
  const home = mkdtempSync(join(tmpdir(), "gate-git-"));
  try {
    const script = () => readFileSync(gatePaths(home).script, "utf8");
    // In a sandbox and on the machine itself: local git does not ask omem, and git gets a wrapper either way.
    for (const sandbox of [true, false]) {
      const dir = syncCommandGate(home, [], sandbox)!;
      expect(script()).toContain("const localGit = true;");
      expect(readFileSync(join(dir, "git"), "utf8")).toContain("command-gate.mjs");
    }
    // A declaration of all of git (an owner-registered one, say) still sends every call to omem.
    syncCommandGate(home, [], true, [{ name: "git" }]);
    expect(script()).toContain("const localGit = false;");
  } finally { rmSync(home, { recursive: true, force: true }); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("没有这类登记时不变：沙箱里本地 git 当场运行，不在沙箱时 git 没有垫片", () => {
  const home = mkdtempSync(join(tmpdir(), "gate-git-"));
  try {
    syncCommandGate(home, [], true);
    expect(readFileSync(gatePaths(home).script, "utf8")).toContain("const localGit = true;");
    expect(syncCommandGate(home, [], false)).toBeNull();
    syncCommandGate(home, [{ command: "samplecli", action: "deny" } as never], false);
    expect(readFileSync(gatePaths(home).script, "utf8")).toContain("const localGit = false;");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const support = sandboxSupport();
it.skipIf(!support.ok)("沙箱运行：git status 在本地跑，push、fetch 经执行器带 git 登录文件跑，结局交给插件的 outcome " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "credential-git-"));
  const home = join(root, "home"), cwd = join(root, "work"), bin = join(root, "bin");
  for (const dir of [home, cwd, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".git-credentials"), "https://demo:fixture@code.example.test\n");
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$1" in
  status) test ! -s "$HOME/.git-credentials" && echo local ;;
  push) test -s "$HOME/.git-credentials" && echo pushed ;;
  fetch) echo "fatal: could not read Username for 'https://code.example.test': terminal prompts disabled" >&2; exit 128 ;;
  *) exit 3 ;;
esac
`, { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  const outcome = vi.fn<NonNullable<CredentialCommand["outcome"]>>((call: CommandOutcomeCall) =>
    call.code !== 0 && call.output.includes("could not read Username") ? { reason: "failed", why: "示例" } : null);
  drops.push(await registerCredential("fixture", { id: "git", name: "示例 Git", login,
    provides: { commands: REMOTE.map(word => ({ name: "git", subcommand: [word], outcome })) } }, () => ({}), app));
  app.config.agents.ownSandbox.mode = "require";
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: personalSpaceId("owner"), title: "示例", input: {} })).id;
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: personalSpaceId("owner"), runId, profile, cwd });
  prep.isolation.box!.plan.ro.push(home, bin);
  try {
    const child = launch("/bin/sh", ["-ec", "git status; git push; git fetch || echo fetch-failed"], { cwd, ownSandbox: prep.isolation.box!, env: { ...profile.env, ...prep.mcp.env } });
    child.stdin.end();
    let out = "", err = "";
    child.stdout.on("data", b => out += b); child.stderr.on("data", b => err += b);
    const [code] = await once(child, "close");
    expect(code, err).toBe(0);
    expect(out.split("\n").filter(Boolean)).toEqual(["local", "pushed", "fetch-failed"]);
    // Only the remote calls went through the executor; status never reached omem.
    const ran = await all<{ detail: string }>(app.db, "select detail from audit_events where action='command.execute' and target='git' order by rowid");
    expect(ran.map(r => JSON.parse(r.detail).argv)).toEqual([["push"], ["fetch"]]);
    await vi.waitFor(() => expect(outcome).toHaveBeenCalledTimes(2));
    expect(outcome.mock.calls.map(([call]) => [call.argv, call.code, call.holder])).toEqual([[["push"], 0, "owner"], [["fetch"], 128, "owner"]]);
    expect(outcome.mock.calls[1]![0].output).toContain("could not read Username");
    // Operation rules on git apply as before: a push the owner forbade does not run, local git is untouched.
    app.config.security.operationRules = [{ id: "no-push", revision: 1, enabled: true, action: "deny", match: { kind: "command", executable: "git", subcommand: ["push"] } }];
    const denied = launch("/bin/sh", ["-c", "git status && git push"], { cwd, ownSandbox: prep.isolation.box!, env: { ...profile.env, ...prep.mcp.env } });
    denied.stdin.end();
    let said = "";
    denied.stdout.on("data", b => said += b); denied.stderr.on("data", b => said += b);
    expect((await once(denied, "close"))[0]).toBe(126);
    expect(said).toContain("local");
    expect(said).not.toContain("pushed");
  } finally {
    await revokeToolToken(prep.token); await server.close();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { existsSync, mkdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { launch, stop } from "../../../../src/kernel/agent/host/spawn.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { egressSupport, sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { remoteGit } from "../../../../src/kernel/agent/git/git-command.ts";
import { executionPermit, memberSshArgs, pendingExecution } from "../../../../src/kernel/agent/commands/command-executor.ts";
import { accountEntry, accountRun, ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";

it("成员的 ssh、scp、sftp 用他账号目录里的 ~/.ssh/config，自己带 -F 的不改", () => {
  const home = mkdtempSync(join(tmpdir(), "omem-ssh-home-"));
  try {
    const args = ["-o", "SendEnv=GIT_PROTOCOL", "git@git.example.test", "git-upload-archive 'a/b.git'"];
    expect(memberSshArgs("ssh", args, home, true)).toEqual(args);
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "config"), "Host git.example.test\n");
    const config = join(realpathSync(home), ".ssh", "config");
    expect(memberSshArgs("ssh", args, realpathSync(home), true)).toEqual(["-F", config, ...args]);
    expect(memberSshArgs("scp", ["a", "b:c"], realpathSync(home), true)).toEqual(["-F", config, "a", "b:c"]);
    expect(memberSshArgs("ssh", ["-F", "/x", "h"], realpathSync(home), true)).toEqual(["-F", "/x", "h"]);
    expect(memberSshArgs("ssh", ["-vF/x", "h"], realpathSync(home), true)).toEqual(["-vF/x", "h"]);
    expect(memberSshArgs("ssh", ["-oForwardAgent=no", "h"], realpathSync(home), true)).toEqual(["-F", config, "-oForwardAgent=no", "h"]);
    expect(memberSshArgs("ssh", args, realpathSync(home), false)).toEqual(args);
    expect(memberSshArgs("git", ["fetch"], realpathSync(home), true)).toEqual(["fetch"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("识别 Git 远端操作及其全局选项", () => {
  expect(remoteGit(["-C", "project", "ls-remote", "origin"])).toBe(true);
  expect(remoteGit(["--git-dir=.git", "fetch"])).toBe(true);
  expect(remoteGit(["-C", "project", "remote", "-v", "update", "--prune"])).toBe(true);
  expect(remoteGit(["submodule", "--quiet", "update", "--jobs", "2", "--remote", "--", "lib"])).toBe(true);
  expect(remoteGit(["archive", "--remote=git@git.example.test:a/b.git", "master", "x.thrift"])).toBe(true);
  expect(remoteGit(["archive", "--format", "tar", "--remote", "origin", "HEAD"])).toBe(true);
  for (const args of [
    ["remote", "-v"], ["remote", "add", "update", "url"], ["remote", "remove", "update"],
    ["submodule", "update", "--init"], ["submodule", "update", "--", "--remote"],
    ["submodule", "update", "--reference", "--remote"], ["submodule", "status", "--remote"],
    ["archive", "HEAD"], ["archive", "HEAD", "--", "--remote"],
  ]) expect(remoteGit(args), args.join(" ")).toBe(false);
  expect(remoteGit(["status"])).toBe(false);
});

it("从本机路径或 file:// 取、推、克隆的不算远端；远端名、网络地址仍算", () => {
  for (const args of [
    ["fetch", "-q", "/tmp/x/library", "HEAD:refs/omem/pulled"],
    ["fetch", "-q", "--update-head-ok", "/tmp/x/repo.bundle", "+refs/*:refs/*"],
    ["clone", "-q", "-c", "core.autocrlf=false", "/tmp/x", "."],
    ["clone", "--bare", "-q", "../example", "bare.git"],
    ["-C", "work", "push", "file:///srv/repo.git", "main"],
    ["ls-remote", "./other"],
  ]) expect(remoteGit(args), args.join(" ")).toBe(false);
  for (const args of [
    ["fetch"], ["fetch", "origin"], ["push", "-qu", "origin", "main"], ["pull", "--rebase"],
    ["clone", "https://git.example.test/a/b.git"], ["clone", "git@git.example.test:a/b.git", "b"],
    ["clone", "--reference", "/tmp/cache", "https://git.example.test/a/b.git"],
    ["fetch", "/tmp/x", "--upload-pack", "ssh://git.example.test/x"],
    ["clone", "--config=remote.origin.url=https://git.example.test/a.git", "/tmp/x"],
    ["fetch", "repo.bundle"],
  ]) expect(remoteGit(args), args.join(" ")).toBe(true);
});

const support = sandboxSupport();
for (const proxy of [false, true]) {
const network = proxy ? egressSupport() : support;
it.skipIf(!network.ok)("同身份执行器流式回传、stdin、退出码和取消 " + (proxy ? "（插件、出网代理）" : "（本人登记）") + (network.reason ?? ""), async () => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "gate-integration-"));
  const home = join(root, "account"), cwd = join(root, "work"), bin = join(home, "bin");
  for (const dir of [join(home, ".fixture"), join(home, ".other"), cwd, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".fixture", "value"), "ready");
  writeFileSync(join(home, ".other", "login"), "other");
  const file = join(bin, "samplecli");
  writeFileSync(file, '#!/bin/sh\ntest "$SAMPLE_TOKEN" = fixture || exit 4\ntest ! -e "$HOME/.backend/session" && test ! -e "$HOME/.other/login" || exit 3\ncat "$HOME/.fixture/value" || exit 2\nprintf "\\n"\nif test "$1" = hold; then trap "" TERM; while test ! -e release; do sleep 0.1; done; touch late; exit; fi\nread line\nprintf "%s" "$line" >&2\nexit 17\n', { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh",
    account: { dirs: [".backend"], owns: [".backend"] } });
  app.config.agents.profiles = [profile];
  vi.stubEnv("SAMPLE_TOKEN", "fixture");
  const sample = { name: "samplecli", state: [".fixture"], loginEnv: ["SAMPLE_TOKEN"] };
  if (!proxy) app.config.security.protectedCommands = [sample];
  const unregister = await registerCredential("fixture", { id: "sample", name: "示例", login: async () => ({ user: "example" }),
    provides: { backends: [profile.id], commands: [...(proxy ? [sample] : []), { name: "othercli", state: [".other"] }] } }, undefined, app);
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  app.config.agents.ownSandbox.mode = "require";
  if (proxy) app.config.security.egress.mode = "all-sandboxed";
  const runId = (await createRun(app, { userId: "owner", kind: "code", title: "示例" })).id;
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId, profile, cwd });
  function invoke(command: string) {
    return launchRun(profile, { app, mcp: prep.mcp, ownSandbox: prep.isolation.box, runId }, (_account, ownSandbox) =>
      launch("/bin/sh", ["-ec", command], { cwd, ownSandbox, env: prep.mcp.env }));
  }
  try {
    const context = (await toolContextForToken(app, prep.token))!;
    const permit = await executionPermit(context, prep.token, { command: "samplecli", args: [], cwd });
    const stream = pendingExecution(prep.token, permit!)!;
    const input = new IncomingMessage(new Socket()), response = new ServerResponse(input);
    response.destroy();
    await expect(stream(input, response)).rejects.toMatchObject({ name: "AbortError" });
    expect(pendingExecution(prep.token, permit!)).toBeUndefined();
    await expect(stream(input, response)).rejects.toThrow("已使用");
    input.destroy();
    if (prep.isolation.box?.homeStore) {
      const local = launch("/bin/sh", ["-ec", 'echo alternate > "$HOME/bin/samplecli"'], { cwd, ownSandbox: prep.isolation.box });
      expect((await once(local, "close"))[0]).toBe(0);
    }
    const child = await invoke('test -z "$SAMPLE_TOKEN"; echo active > "$HOME/.backend/session"; test ! -e "$HOME/.fixture/value"; exec samplecli');
    let stderr = "";
    child.stderr.on("data", chunk => stderr += chunk);
    const closed = once(child, "close");
    const first = await Promise.race([once(child.stdout, "data").then(([data]) => String(data)), closed.then(() => stderr)]);
    expect(first.trimEnd()).toBe("ready");
    child.stdin.end("from stdin\n");
    expect((await closed)[0]).toBe(17);
    // A credential command that failed for a reason omem did not recognize gets one line on how to report it.
    expect(stderr.replace(/\[omem\] [^\n]*report_command_trouble[^\n]*\n?$/, "")).toBe("from stdin");
    expect(readFileSync(join(home, ".backend/session"), "utf8")).toBe("active\n");
    const interrupted = await invoke('exec samplecli hold');
    const exit = once(interrupted, "close");
    await Promise.race([once(interrupted.stdout, "data"), exit.then(() => { throw new Error("未进入执行器"); })]);
    stop(interrupted); await exit;
    // Wait for the executor to reap the process, even if the event loop was
    // too busy to observe its first byte within a fixed number of seconds.
    try {
      await vi.waitFor(async () => expect((await runEvents(app, runId)).map(e => e.data)).toContainEqual(
        expect.objectContaining({ cancelled: true, exitCode: null })), { timeout: 8_000 });
    } finally { writeFileSync(join(cwd, "release"), ""); }
    expect(existsSync(join(cwd, "late"))).toBe(false);
    app.config.security.operationRules = [{
      id: "sample-deny", enabled: true, revision: 1, action: "deny", title: "示例拒绝",
      match: { kind: "command", executable: "samplecli" },
    }];
    const denied = await invoke("exec samplecli");
    denied.stdin.end();
    let reason = "";
    denied.stderr.on("data", chunk => reason += chunk);
    expect((await once(denied, "close"))[0]).toBe(126);
    expect(reason).toContain("示例拒绝");
  } finally {
    await revokeToolToken(prep.token); await server.close(); unregister(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);
}

it.skipIf(!support.ok)("多个调用入口使用同一条拒绝规则，模拟登录只在执行器可读 " + (support.reason ?? ""), async () => {
  const { symlinkSync, copyFileSync, existsSync } = await import("node:fs");
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "gate-paths-"));
  const home = join(root, "account"), cwd = join(root, "work"), bin = join(root, "bin");
  const pkg = join(root, "install", "node_modules", "samplecli");
  const python = join(root, "python");
  const modules = join(python, "lib", "python3", "site-packages");
  const module = join(modules, "samplepkg");
  for (const dir of [home, cwd, bin, pkg, join(python, "bin"), module]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".git-credentials"), "fixture");
  vi.stubEnv("GH_TOKEN", "fixture-gh");
  writeFileSync(join(bin, "gh"), '#!/bin/sh\ntest "$GH_TOKEN" = fixture-gh && test -z "${NPM_TOKEN+x}"\n', { mode: 0o755 });
  writeFileSync(join(home, ".npmrc"), 'registry=https://registry.example.org/\n//registry.example.org/:_authToken=${NPM_TOKEN}\n');
  writeFileSync(join(bin, "npm"), String.raw`#!/usr/bin/env node
const config = require("node:fs").readFileSync(process.env.HOME + "/.npmrc", "utf8");
const token = config.match(/^\/\/registry\.example\.org\/:_authToken=\$\{(\w+)\}$/m)?.[1];
process.exit(token && process.env[token] === "fixture-npm" && !("GH_TOKEN" in process.env) ? 0 : 23);
`, { mode: 0o755 });
  const pnpm = join(root, "standalone-pnpm");
  mkdirSync(join(pnpm, "bin"), { recursive: true }); mkdirSync(join(pnpm, "dist"));
  writeFileSync(join(pnpm, "package.json"), JSON.stringify({ name: "pnpm" }));
  writeFileSync(join(pnpm, "bin", "pnpm"), '#!/usr/bin/env node\nimport("../dist/pnpm.mjs");\n', { mode: 0o755 });
  writeFileSync(join(pnpm, "dist", "pnpm.mjs"), 'if (process.env.NPM_TOKEN !== "fixture-npm") process.exit(23);');
  const entry = join(pkg, "cli.js"), link = join(bin, "samplecli");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ bin: { samplecli: "./cli.js" } }));
  writeFileSync(entry, '#!/usr/bin/env node\nconst fs=require("node:fs"); process.exit(fs.existsSync(process.env.HOME+"/.git-credentials") && fs.statSync(process.env.HOME+"/.git-credentials").size ? 0 : 23);', { mode: 0o755 });
  symlinkSync(entry, link);
  writeFileSync(join(module, "__main__.py"), "print('fixture')\n");
  writeFileSync(join(module, "__init__.py"), "def main(): pass\n");
  writeFileSync(join(python, "bin", "samplepy"), "#!/usr/bin/env python3\nfrom samplepkg import main\nmain()\n", { mode: 0o755 });
  const dispatcher = join(bin, "fixture-dispatch");
  copyFileSync("/bin/true", dispatcher);
  symlinkSync(dispatcher, join(bin, "guarded-tool"));
  symlinkSync(dispatcher, join(bin, "ordinary-tool"));
  const git = join(bin, "git");
  writeFileSync(git, `#!/bin/sh
case "$1 $2" in
  'status '| 'remote -v'| 'remote add'| 'remote remove') test ! -s "$HOME/.git-credentials" ;;
  *) test -s "$HOME/.git-credentials" || exit 23 ;;
esac
`, { mode: 0o755 });
  copyFileSync(git, join(cwd, "git-fixture"));
  copyFileSync(entry, join(cwd, "copy.js"));
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", [bin, join(pnpm, "bin"), join(python, "bin"), process.env.PATH].join(":"));
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  app.config.agents.ownSandbox.mode = "require";
  app.config.security.operationRules = ["samplecli", "guarded-tool", "samplepy"].map(executable => ({
    id: executable, revision: 1, enabled: true, action: "deny", match: { kind: "command", executable },
  }));
  app.config.security.operationRules.push({ id: "npm-install", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: "npm" } });
  app.config.security.operationRules.push({ id: "pnpm-install", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: "pnpm" } });
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh", env: { NPM_TOKEN: "fixture-npm" } });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: null, profile, cwd });
  const box = prep.isolation.box!;
  box.plan.ro.push(home, bin, pkg, python);
  async function invoke(exe: string, args: string[]) {
    const child = launch(exe, args, { cwd, ownSandbox: box, env: { ...profile.env, ...prep.mcp.env } });
    let out = "";
    child.stderr.on("data", b => out += b);
    const [code] = await once(child, "close");
    return { code, out };
  }
  try {
    const cases: [string, string[]][] = [
      [link, []], ["/usr/bin/env", ["-i", link]], ["/usr/bin/env", ["PATH=" + bin, "samplecli"]],
      ["/bin/sh", ["-c", 'exec "$1"', "sh", link]], [process.execPath, [entry]],
      [process.execPath, ["-e", 'process.exit(require("node:child_process").spawnSync(process.argv[1],{stdio:"inherit"}).status)', link]],
    ];
    if (existsSync("/usr/bin/python3")) cases.push(["/usr/bin/python3", ["-c", "import subprocess,sys; sys.exit(subprocess.call(sys.argv[1:]))", link]]);
    if (existsSync("/usr/bin/python3")) cases.push(["/usr/bin/env", ["PYTHONPATH=" + modules, "/usr/bin/python3", "-m", "samplepkg"]]);
    for (const [exe, args] of cases) {
      const { code, out } = await invoke(exe, args);
      expect(code, exe + " " + out).toBe(126);
      expect(out).toContain("[omem]");
    }
    expect((await invoke(join(bin, "ordinary-tool"), [])).code).toBe(0);
    expect((await invoke(join(bin, "guarded-tool"), [])).code).toBe(126);
    expect((await invoke(dispatcher, [])).code).toBe(126);
    expect((await invoke(process.execPath, [join(cwd, "copy.js")])).code).toBe(23);
    const auth = await invoke("/bin/sh", ["-ec", [
      'test -z "${GH_TOKEN+x}${NPM_TOKEN+x}"',
      'GH_TOKEN=from-request gh auth status',
      'NPM_TOKEN=from-request npm install',
    ].join("\n")]);
    expect(auth.code, auth.out).toBe(0);
    const logins = await all(app.db, "select target, detail from audit_events where action='command.execute' and target in ('gh','npm') order by rowid");
    expect(logins.map(row => [row.target, JSON.parse(String(row.detail))])).toEqual([
      ["gh", { runId: null, argv: ["auth", "status"], cwd }],
      ["npm", { runId: null, argv: ["install"], cwd }],
    ]);
    const install = await invoke("/bin/sh", ["-ec", "pnpm install"]);
    expect(install.code, install.out).toBe(0);
    const remote = await invoke("/bin/sh", ["-ec", [
      "git status", "git remote -v", "git remote add update url", "git remote remove update",
      "git push", "git -C . remote update --prune origin",
      "git submodule update --init --remote -- 'vendor/private lib'",
    ].join("\n")]);
    expect(remote.code, remote.out).toBe(0);
    expect((await invoke(join(cwd, "git-fixture"), ["push"])).code).toBe(23);
    const rows = await all(app.db, "select detail from audit_events where action='command.execute' and target='git' order by rowid");
    expect(rows.map(row => JSON.parse(String(row.detail)))).toEqual([
      expect.objectContaining({ argv: ["push"], cwd }),
      expect.objectContaining({ argv: ["-C", ".", "remote", "update", "--prune", "origin"], cwd }),
      expect.objectContaining({ argv: ["submodule", "update", "--init", "--remote", "--", "vendor/private lib"], cwd }),
    ]);
    expect((await invoke("/bin/sh", ["-ec", 'test ! -s "$HOME/.git-credentials"; test ! -e "$1/omem.db"', "sh", app.home])).code).toBe(0);
  } finally {
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it.skipIf(!support.ok).each(["本人登记", "凭据插件"])("%s 的成员命令仅恢复本账号的声明目录和变量", async source => {
  const { localAccount, ensureAccountHome } = await import("../../../../src/kernel/agent/accounts/accounts.ts");
  const { issueToolToken } = await import("../../../../src/agents/tools.ts");
  const { createUser } = await import("../../../../src/core/users.ts");
  const { agentToolEnv } = await import("../../../../src/agents/tool-cli.ts");
  const { commandGateDir } = await import("../../../../src/kernel/agent/commands/command-gate.ts");
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "member-command-"));
  const home = join(root, "owner"), cwd = join(root, "work"), bin = join(root, "bin");
  for (const dir of [join(home, ".fixture"), cwd, bin]) mkdirSync(dir, { recursive: true });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  vi.stubEnv("SAMPLE_TOKEN", "owner"); vi.stubEnv("ALTERNATE_TOKEN", "owner");
  const sample = { name: "samplecli", state: [".fixture"], loginEnv: ["SAMPLE_TOKEN", "ALTERNATE_TOKEN"] };
  // A plugin may declare a login file as well: mounted once it exists, never made as a folder.
  const plugin = source === "凭据插件";
  const unregister = plugin ? await registerCredential("fixture", {
    id: "sample", name: "示例", login: async () => ({ user: "example" }), provides: { commands: [{ ...sample, stateFiles: [".fixture-auth/auth.json"] }] },
  }) : undefined;
  if (source === "本人登记") app.config.security.protectedCommands = [sample];
  await createUser(app, { id: "member", name: "示例成员", role: "member" });
  const member = await ensureAccountHome(app, "member");
  writeFileSync(join(member, ".fixture", "login"), "member");
  writeFileSync(join(home, ".fixture", "login"), "owner");
  if (plugin) {
    expect(statSync(join(member, ".fixture-auth")).isDirectory()).toBe(true);
    expect(existsSync(join(member, ".fixture-auth", "auth.json"))).toBe(false);
    writeFileSync(join(member, ".fixture-auth", "auth.json"), "+file");
  }
  writeFileSync(join(bin, "samplecli"), '#!/bin/sh -e\ntest "$SAMPLE_TOKEN" = member\ntest -z "${ALTERNATE_TOKEN+x}${OTHER_TOKEN+x}"\ncat "$HOME/.fixture/login"\nif [ -e "$HOME/.fixture-auth/auth.json" ]; then cat "$HOME/.fixture-auth/auth.json"; fi\n', { mode: 0o755 });
  const account = await localAccount(app, "member", "fixture");
  account.env = { SAMPLE_TOKEN: "member", OTHER_TOKEN: "unrelated" };
  const profile = { ...agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh", env: { ALTERNATE_TOKEN: "shared-profile" } }), ownAccount: account };
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const token = issueToolToken({ actor: "agent", userId: "member", commandHomeUser: "member", runId: null, spaceId: "", spaces: [], tools: null, commandSandbox: { profile, workspace: { ro: [], rw: [cwd] } } });
  try {
    const child = launch("/bin/sh", ["-ec", 'test -z "${SAMPLE_TOKEN+x}${ALTERNATE_TOKEN+x}${OTHER_TOKEN+x}"; test ! -e "$HOME/.fixture/login"; test ! -e "$1/.fixture/login"; test ! -s "$HOME/.fixture-auth/auth.json"; exec samplecli', "sh", home],
      { cwd, sandbox: account, env: agentToolEnv(app.home, app.baseUrl, token, commandGateDir(app, true)) });
    child.stdin.end();
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", b => output += b);
    expect((await once(child, "close"))[0], output).toBe(0);
    expect(output).toBe(plugin ? "member+file" : "member");
  } finally {
    await revokeToolToken(token); await server.close(); unregister?.(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

const kubeconfigs = [
  { name: "默认目录", keys: ["standard"] },
  { name: "自定义目录", keys: ["external"] },
  { name: "多文件列表", keys: ["external", "standard"] },
] as const;
for (const user of [OWNER, "member"]) {
  const denied = user === OWNER ? ["hidden", "state", "data"] as const : ["other", "link", "state", "data"] as const;
  const cases = [...kubeconfigs.map(item => ({ ...item, allowed: true })), ...denied.map(key => ({ name: key, keys: [key], allowed: false }))];
  it.skipIf(!support.ok).each(cases)(`kubectl 按 ${user} 的 KUBECONFIG 读取配置：$name`, async ({ name, keys, allowed }) => {
    const app = await testApp();
    const root = mkdtempSync(join(tmpdir(), "kube-login-"));
    const ownerHome = join(root, "owner"), cwd = join(root, "work"), bin = join(root, "bin");
    const member = user !== OWNER;
    if (member) await createUser(app, { id: user, name: "示例成员", role: "member" });
    const home = member ? await ensureAccountHome(app, user) : ownerHome;
    const external = join(member ? home : root, "external");
    const paths = {
      standard: join(home, ".kube", "project.yaml"), external: join(external, "other project.yaml"),
      hidden: join(home, ".kube", "private.yaml"), state: join(home, ".codex", "session"),
      data: join(app.home, "private.yaml"), other: join(ownerHome, "other.yaml"), link: join(home, "linked.yaml"),
    };
    for (const dir of [cwd, bin, ...Object.values(paths).map(dirname)]) mkdirSync(dir, { recursive: true });
    for (const [key, path] of Object.entries(paths)) {
      if (key === "link") symlinkSync(paths.other, path);
      else writeFileSync(path, key + "\n");
    }
    writeFileSync(join(external, "sibling"), "private");
    writeFileSync(join(bin, "kubectl"), `#!/bin/sh -e
test ! -e "$1/sibling"
IFS=:
for file in $KUBECONFIG; do cat "$file"; done
`, { mode: 0o755 });
    const files = keys.map(key => paths[key]);
    const config = files.join(":");
    vi.stubEnv("HOME", ownerHome); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
    vi.stubEnv("OMEM_DESKTOP_TOOLS", "off");
    vi.stubEnv("KUBECONFIG", !member && files.length === 1 ? config : paths.other);
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh", stateLayout: "codex" });
    if (files.length > 1 || member) profile.env.KUBECONFIG = member ? paths.other : config;
    const entry = accountEntry(app, "codex")!;
    const account = member ? await accountRun(app, user, { ...entry, account: { ...entry.account, env: { KUBECONFIG: config } } }) : undefined;
    account?.ro.push(bin);
    app.config.agents.ownSandbox.mode = "require";
    if (name === "hidden") app.config.agents.ownSandbox.hidden = [dirname(paths.hidden)];
    const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
    const runProfile = { ...profile, ownAccount: account };
    const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: personalSpaceId(user), userId: user, runId: null, profile: runProfile, cwd });
    prep.isolation.box?.plan.ro.push(home, external, bin);
    try {
      const child = launch("/bin/sh", ["-ec", `
test -z "$KUBECONFIG"
dir=$1
shift
for file do test ! -s "$file"; done
echo agent-checked
KUBECONFIG=from-request exec kubectl "$dir"
`, "sh", external, ...files], { cwd, ownSandbox: prep.isolation.box, sandbox: account, env: { ...profile.env, ...prep.mcp.env } });
      child.stdin.end();
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => stdout += chunk);
      child.stderr.on("data", chunk => stderr += chunk);
      const [code] = await once(child, "close");
      if (allowed) {
        expect(code, stderr).toBe(0);
        expect(stdout).toBe(["agent-checked", ...keys, ""].join("\n"));
      } else {
        expect(stdout, stderr).toBe("agent-checked\n");
        expect(code, stderr).not.toBe(0);
        expect(stderr).toMatch(/KUBECONFIG|账号状态目录/);
      }
    } finally {
      await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
      app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
    }
  });
}

it.skipIf(!support.ok)("成员借用本人 AI 登录的沙箱运行：插件登记的写命令经执行器用他的 HOME 和登录变量，带工作区和 stdin，结果记到他名下", async () => {
  const { issueToolToken } = await import("../../../../src/agents/tools.ts");
  const { run } = await import("../../../../src/core/db.ts");
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "borrowed-ai-command-"));
  const ownerHome = join(root, "owner"), cwd = join(root, "work"), bin = join(root, "bin");
  for (const dir of [join(ownerHome, ".fixture"), cwd, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ownerHome, ".fixture", "login"), "owner");
  writeFileSync(join(cwd, "change.patch"), "patch-body");
  vi.stubEnv("HOME", ownerHome); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  vi.stubEnv("SAMPLE_TOKEN", "owner");
  // The member's login of the plugin's backend says where his token is; the owner's environment has his own.
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh",
    account: { dirs: [".backend"], owns: [".backend"], env: { SAMPLE_TOKEN: "{home}/.fixture/token" } } });
  app.config.agents.profiles = [profile];
  const sample = { name: "samplecli", state: [".fixture"], loginEnv: ["SAMPLE_TOKEN"],
    memberInstallView({ cacheDir }: { cacheDir: string }) {
      const current = join(cacheDir, "v1");
      mkdirSync(current, { recursive: true });
      writeFileSync(join(current, "catalog"), "new");
      return [{ source: "v1/catalog", target: ".fixture/catalog" }];
    } };
  const unregister = await registerCredential("fixture", { id: "sample", name: "示例", login: async () => ({ user: "example" }),
    provides: { backends: [profile.id], commands: [sample] } }, undefined, app);
  await createUser(app, { id: "member", name: "示例成员", role: "member" });
  const member = await ensureAccountHome(app, "member");
  mkdirSync(join(member, ".fixture"), { recursive: true });
  writeFileSync(join(member, ".fixture", "login"), "member");
  writeFileSync(join(member, ".fixture", "catalog"), "old");
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('member','fixture:sample','logged-in','{\"scope\":\"self\"}')");
  writeFileSync(join(bin, "samplecli"), `#!/bin/sh -e
test "$SAMPLE_TOKEN" = "$HOME/.fixture/token"
test "$(cat "$HOME/.fixture/catalog")" = new
if (printf bad > "$HOME/.fixture/catalog") 2>/dev/null; then exit 19; fi
cat "$HOME/.fixture/login"; printf " "
cat "$2"; printf " "
read line; printf "%s" "$line"
`, { mode: 0o755 });
  app.config.agents.ownSandbox.mode = "require";
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: personalSpaceId("member"), title: "示例", input: {} })).id;
  // The member's run on the owner's AI login: no account of his on the profile, so the owner's sandbox.
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: personalSpaceId("member"), userId: "member", runId, profile, cwd });
  expect(prep.isolation.box).toBeTruthy();
  prep.isolation.box!.plan.ro.push(bin);
  try {
    const invoke = () => {
      const child = launch("/bin/sh", ["-ec", 'printf "stdin-body\\n" | samplecli commit change.patch'],
        { cwd, ownSandbox: prep.isolation.box, env: { ...profile.env, ...prep.mcp.env } });
      child.stdin.end();
      let stdout = "", stderr = "";
      child.stdout.on("data", b => stdout += b); child.stderr.on("data", b => stderr += b);
      return once(child, "close").then(([code]) => ({ code, stdout, stderr }));
    };
    const result = await invoke();
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("member patch-body stdin-body");
    expect(readFileSync(join(member, ".fixture", "catalog"), "utf8")).toBe("old");
    const audit = await all<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action='command.execute' and target='samplecli'");
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe("member");
    expect(JSON.parse(audit[0].detail)).toMatchObject({ holder: "member", argv: ["commit", "change.patch"] });
    // The wrapper's outcome report counts for him.
    const used = await all<{ user_id: string }>(app.db, "select user_id from credential_holds where kind='fixture:sample' and last_used_at is not null");
    expect(used.map(r => r.user_id)).toEqual(["member"]);
    // Without a usable login of his the executor does not run it, and the owner's login is never used.
    await run(app.db, "update credential_holds set state='expired' where user_id='member'");
    const refused = await invoke();
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain("owner");
    expect(refused.stderr).toContain("示例成员没有可用的示例登录");
  } finally {
    await revokeToolToken(prep.token); await server.close(); unregister(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it.skipIf(!support.ok).each(["本人沙箱", "成员自有账号"])("%s：受保护命令在本轮 /tmp 的子目录里运行，写出的文件 Agent 读得到；不在共享目录时在隔离目录运行并说明", async kind => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "executor-tmp-"));
  const home = join(root, "owner"), cwd = join(root, "work"), bin = join(root, "bin");
  for (const dir of [home, cwd, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "samplecli"), '#!/bin/sh -e\npwd\nprintf done > made\n', { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off"); vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  app.config.security.protectedCommands = [{ name: "samplecli", state: [], loginEnv: [] }];
  app.config.agents.ownSandbox.mode = "require";
  const member = kind === "成员自有账号";
  const user = member ? (await createUser(app, { id: "member", name: "示例成员", role: "member" })).id : OWNER;
  if (member) await ensureAccountHome(app, user);
  const { localAccount } = await import("../../../../src/kernel/agent/accounts/accounts.ts");
  const base = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const account = member ? await localAccount(app, user, base.id) : undefined;
  const profile = { ...base, ownAccount: account };
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: personalSpaceId(user), title: "示例", input: {} })).id;
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: personalSpaceId(user), userId: user, runId, profile, cwd });
  try {
    const child = launch("/bin/sh", ["-ec", [
      "mkdir -p /tmp/w1/sub", "cd /tmp/w1/sub",
      'test "$(samplecli)" = /tmp/w1/sub', 'test "$(cat made)" = done',
      "cd /", "samplecli 2> /tmp/err > /tmp/out", 'test "$(cat /tmp/out)" = /tmp/.omem-executor-tmp', "grep -q 隔离目录 /tmp/err", "test ! -e /tmp/.omem-executor-tmp/made",
    ].join("\n")], { cwd, ownSandbox: prep.isolation.box, sandbox: account, workspace: prep.workspace, env: prep.mcp.env });
    child.stdin.end();
    let stderr = "";
    child.stderr.on("data", chunk => stderr += chunk);
    expect((await once(child, "close"))[0], stderr).toBe(0);
    const tmp = (prep.isolation.box?.plan.privateTmp ?? prep.workspace?.privateTmp)!;
    expect(readFileSync(join(tmp, "w1", "sub", "made"), "utf8")).toBe("done");
  } finally {
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs();
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
}, 45000);

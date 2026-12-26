import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { agentToolEnv } from "../../../../src/agents/tool-cli.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run as sql } from "../../../../src/core/db.ts";
import { createUser, nameForOthers, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { ensureAccountHome, localAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { reportCommandTrouble } from "../../../../src/kernel/agent/commands/command-trouble.ts";
import { credentialExecution } from "../../../../src/kernel/agent/credentials/credential-execution.ts";
import { credentialCommand, credentialOutcome, deniedWrite } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { lentGitHosts, memberGitEnv, readsOnOwnerGit } from "../../../../src/kernel/agent/git/owner-git.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { testApp } from "../../../helpers.ts";

/** 小王 has no Git login; the owner's Git reaches git.example.test over SSH, where a folder on this machine answers. */
let app: Awaited<ReturnType<typeof testApp>>, root: string;
const drops: (() => void)[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const plugin = async (command: Partial<CredentialCommand> = {}) => drops.push(await registerCredential("corp", { id: "git", name: "公司 Git", login: async () => ({ user: "wang" }),
  provides: { commands: ["clone", "fetch", "pull", "push", "ls-remote"].map(word => ({ name: "git", subcommand: [word], hosts: ["git.example.test"], ...command })) } }, () => ({}), app));

beforeEach(async () => {
  app = await testApp();
  root = realpathSync(mkdtempSync(join(tmpdir(), "omem-owner-git-")));
  await createUser(app, { id: "wang", name: "小王", email: "wang@example.com" });
});
afterEach(() => {
  for (const drop of drops.splice(0)) drop();
  vi.unstubAllEnvs();
  app.db.close();
  for (const dir of [app.home, root]) rmSync(dir, { recursive: true, force: true });
});

it("只借插件声明的主机，只借读；他自己登录好了就不借", async () => {
  expect(await lentGitHosts(app, "wang")).toEqual([]);
  await plugin();
  expect(await lentGitHosts(app, "wang")).toEqual(["git.example.test"]);
  expect(await lentGitHosts(app, OWNER)).toEqual([]);
  expect(await readsOnOwnerGit(app, "wang", ["clone", "https://git.example.test/a/b.git"])).toBe(true);
  expect(await readsOnOwnerGit(app, "wang", ["fetch", "origin"])).toBe(true);
  expect(await readsOnOwnerGit(app, "wang", ["clone", "git@code.example.com:a/b.git"])).toBe(false);
  expect(await readsOnOwnerGit(app, "wang", ["push", "origin", "main"])).toBe(false);
  expect(await readsOnOwnerGit(app, "wang", ["status"])).toBe(false);
  await ensureAccountHome(app, "wang");
  await sql(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('wang','corp:git','logged-in','{\"scope\":\"self\"}')");
  expect(await lentGitHosts(app, "wang")).toEqual([]);
});

it("插件没写主机的不借", async () => {
  await plugin({ hosts: undefined });
  expect(await lentGitHosts(app, "wang")).toEqual([]);
});

it("远端拒绝读取，插件识别或助手报告后都不再请主人批准写入，推送仍须批准", async () => {
  await plugin({ outcome: call => call.output === "refused" ? { reason: "denied" } : null });
  app.config.credentials.ownerFallback = true;
  const userId = "wang", spaceId = personalSpaceId(userId);
  const runId = (await createRun(app, { userId, kind: "ask", spaceId, title: "核对默认分支", input: {} })).id;
  const ctx = { app, userId, runId, spaceId, actor: "agent" as const, commandHomeUser: userId, spaces: [spaceId], tools: null };
  const repo = "git@git.example.test:team/shop.git", command = "git";
  const args = ["ls-remote", "--symref", repo, "HEAD"];
  await credentialOutcome(app, userId, runId, { command, args, code: 128, output: "unrecognized error" });
  const report = await reportCommandTrouble(ctx, { command, args, kind: "denied", why: "仓库拒绝读取" });
  expect(report).toContain("读取权限");
  expect(report).not.toMatch(/写操作|原样再运行|自己的登录/);
  expect(deniedWrite(userId, "corp:git", command, args)).toBe(false);
  // Retrying still goes through the Git executor, never a generic owner-login fallback.
  expect(await credentialExecution(ctx, credentialCommand(command, args)!, args, () => true, new AbortController().signal, true)).toBeUndefined();

  const refused = (args: string[]) => credentialOutcome(app, userId, runId, { command, args, code: 128, output: "refused" });
  for (const read of [["-C", "repo", "ls-remote", "origin", "refs/heads/main"], ["fetch", "origin", "push"], ["clone", repo]]) {
    expect((await refused(read)).notice).toContain("读取权限");
    expect(deniedWrite(userId, "corp:git", command, read)).toBe(false);
  }
  const push = ["-C", "repo", "push", "origin", "main"];
  expect((await refused(push)).notice).toContain("写操作");
  expect(deniedWrite(userId, "corp:git", command, push)).toBe(true);
  expect(deniedWrite(userId, "corp:git", "other", push)).toBe(false);
});

it("成员的运行里提交署他的名，主人的运行不改", async () => {
  expect(await memberGitEnv(app, "wang")).toEqual({ GIT_AUTHOR_NAME: "小王", GIT_AUTHOR_EMAIL: "wang@example.com", GIT_COMMITTER_NAME: "小王", GIT_COMMITTER_EMAIL: "wang@example.com" });
  expect(await memberGitEnv(app, OWNER)).toEqual({});
  await sql(app.db, "update users set email = null where id = 'wang'");
  expect(await memberGitEnv(app, "wang")).toEqual({});
});

const support = sandboxSupport();
it.skipIf(!support.ok)("成员沙箱里的 git：拉取由宿主用本人的密钥接通，密钥不进沙箱；推送拒绝 " + (support.reason ?? ""), async () => {
  const home = join(root, "owner"), cwd = join(root, "work"), remotes = join(root, "remotes"), log = join(root, "ssh.log");
  for (const dir of [join(home, ".ssh"), cwd, join(remotes, "team")]) mkdirSync(dir, { recursive: true });
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", "a.txt"); git(seed, "commit", "-qm", "first");
  git(root, "clone", "-q", "--bare", seed, join(remotes, "team/shop.git"));
  writeFileSync(join(home, ".ssh/id_demo"), "fixture-key");
  // The other end: what the owner's ssh would run there, in the folder of repositories.
  const ssh = join(root, "ssh.sh");
  writeFileSync(ssh, `#!/bin/sh\necho "$@" >> '${log}'\nfor last do :; done\ncd '${remotes}' && exec sh -c "$last"\n`, { mode: 0o755 });
  writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = 主人\n\temail = owner@example.com\n[core]\n\tsshCommand = ${ssh}\n[url "git@git.example.test:"]\n\tinsteadOf = https://git.example.test/\n`);
  vi.stubEnv("HOME", home); vi.stubEnv("GIT_CONFIG_GLOBAL", undefined); vi.stubEnv("OMEM_DESKTOP_TOOLS", "off");
  await plugin();
  await ensureAccountHome(app, "wang");
  const account = await localAccount(app, "wang", "fixture");
  const profile = { ...agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" }), ownAccount: account };
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const runId = (await createRun(app, { userId: "wang", kind: "ask", spaceId: personalSpaceId("wang"), title: "示例", input: {} })).id;
  const token = issueToolToken({ actor: "agent", userId: "wang", commandHomeUser: "wang", runId, spaceId: "", spaces: [], tools: null, commandSandbox: { profile, workspace: { ro: [], rw: [cwd] } } });
  const sh = async (script: string) => {
    const child = launch("/bin/sh", ["-ec", script], { cwd, sandbox: account, env: agentToolEnv(app.home, app.baseUrl, token, commandGateDir(app, true)) });
    child.stdin.end();
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => out += chunk);
    const [code] = await once(child, "close");
    return { code, out };
  };
  try {
    // By either address, and again in the clone, whose remote says neither.
    const read = await sh(`test ! -e '${home}/.ssh/id_demo'
git clone -q https://git.example.test/team/shop.git one
git clone -q git@git.example.test:team/shop.git two
git -C one fetch origin
git -C one ls-remote origin refs/heads/main`);
    expect(read.code, read.out).toBe(0);
    expect(read.out).toContain(git(seed, "rev-parse", "HEAD"));
    expect(readFileSync(join(cwd, "two/a.txt"), "utf8")).toBe("a\n");
    const push = await sh("git -C one push origin HEAD:refs/heads/mine");
    expect(push.code, push.out).not.toBe(0);
    expect(push.out).toContain(`用${await nameForOthers(app, OWNER)}的 Git 只能拉取`);
    expect(git(join(remotes, "team/shop.git"), "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    // Only reads reached the owner's ssh, with nothing of the member's choosing among its options.
    const asked = readFileSync(log, "utf8").trim().split("\n");
    expect(asked).toHaveLength(4);
    for (const line of asked) expect(line).toMatch(/^-T -o BatchMode=yes .* git@git\.example\.test git-upload-pack '\/?team\/shop\.git'$/);
    expect((await all<{ actor: string; target: string; detail: string }>(app.db, "select actor, target, detail from audit_events where action='credentials.git'")).map(r => [r.actor, r.target, JSON.parse(r.detail).holder]))
      .toEqual(Array(4).fill(["wang", "git.example.test/team/shop", OWNER]));
    expect((await runEvents(app, runId)).map(e => (e.data as { text?: string }).text).filter(t => t?.includes("的 Git 拉取"))).toHaveLength(1);
    // Another host is not answered for: the sandbox's own ssh takes it, which knows nobody.
    const other = await sh("git ls-remote git@code.example.invalid:team/shop.git");
    expect(other.code).not.toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
    expect(existsSync(join(cwd, "one/.git"))).toBe(true);
  } finally {
    await revokeToolToken(token);
    await server.close();
  }
}, 60_000);

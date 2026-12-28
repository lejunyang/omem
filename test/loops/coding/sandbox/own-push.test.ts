import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialCommand, CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { all, run as sql } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, nameForOthers, OWNER } from "../../../../src/core/users.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import * as executor from "../../../../src/kernel/agent/commands/command-executor.ts";
import { credentialHold, registerCredential, setCredentialSharing } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { remoteAddress } from "../../../../src/kernel/agent/git/git-host.ts";
import { memberGitMount } from "../../../../src/kernel/agent/git/member-git.ts";
import { createRun, getRun, runEvents, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { answerAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { branchStatus, planBranch, settleCodeWorks, settleRound } from "../../../../src/loops/coding/branch/code-branch.ts";
import { queueBranchSync, runQueuedBranchSync } from "../../../../src/loops/coding/branch/code-round-sync.ts";
import { gentle, remoteOf } from "../../../../src/loops/coding/branch/delegation-remote.ts";
import { leaseWorkspace } from "../../../../src/loops/coding/branch/workspaces.ts";
import type { WorktreeRef } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { afterWorkCompleted } from "../../../../src/loops/coding/checks/code-ci.ts";
import { applyCodeRun, othersReviewOf } from "../../../../src/loops/coding/code.ts";
import { askConfirm } from "../../../../src/loops/coding/review/review-chain.ts";
import { workPatches } from "../../../../src/loops/coding/tasks/code-tasks.ts";
import { createCodeRound } from "../../../../src/loops/supervise/supervisor-code.ts";
import { testApp } from "../../../helpers.ts";

/**
 * A delegation 小王 started with a space role only: the repository's remote is git.example.com, which this machine's Git
 * configuration takes to one folder (`host`) and 小王's own login to another (`wang`). Whatever goes over his login is
 * recorded; anything that went over this machine's would show in, or come from, the `host` copy.
 */
const real = sandboxSupport();
const REMOTE = "https://git.example.com/team/shop.git";
let app: Awaited<ReturnType<typeof testApp>>, server: FastifyInstance | undefined;
let base: string, root: string, wang: string, host: string, hostMain: string;
let calls: { user: string; argv: string[] }[];
const drops: (() => void)[] = [];
const check = vi.fn<NonNullable<CredentialDef["check"]>>();
const slash = (path: string) => path.replace(/\\/g, "/");
const g = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tip = (dir: string, ref: string) => git(dir, ["rev-parse", "--verify", "--quiet", ref]).stdout.trim();
const commit = (dir: string, file: string) => { writeFileSync(join(dir, file), `${file}\n`); g(dir, "add", file); g(dir, "commit", "-qm", file); return g(dir, "rev-parse", "HEAD"); };

/** Somebody else's commit on `branch` over there, on top of `parent`. */
function theirs(remote: string, branch: string, message: string, parent = "refs/heads/main") {
  const made = g(remote, "commit-tree", "refs/heads/main^{tree}", "-p", parent, "-m", message);
  g(remote, "update-ref", `refs/heads/${branch}`, made);
  return made;
}

/** The addresses his login rewrites, as a plugin's login leaves them in his account folder. */
function gitconfig(from: string[], to: string) {
  const home = accountHome(app, "wang");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), `[url "${slash(to)}/"]\n${from.map(f => `\tinsteadOf = ${f}\n`).join("")}`);
}
async function logIn() {
  mkdirSync(accountHome(app, "wang"), { recursive: true });
  await sql(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('wang','corp:git','logged-in','{\"scope\":\"self\"}') on conflict(user_id,kind) do update set state='logged-in'");
}
async function plugin(command: Partial<CredentialCommand> = {}) {
  const outcome: CredentialCommand["outcome"] = (call) => call.output.includes("no write access") ? { reason: "denied", applyUrl: "https://git.example.com/apply" }
    : call.output.includes("login expired") ? { reason: "expired" } : null;
  drops.push(await registerCredential("corp", { id: "git", name: "公司 Git", login: async () => ({ user: "wang" }), check: (ctx) => check(ctx),
    provides: { commands: ["clone", "fetch", "pull", "push", "ls-remote"].map(word => ({ name: "git", subcommand: [word], hosts: ["git.example.com"], outcome, ...command })) } }, () => ({}), app));
}
/** The other end says no to a push. */
const refuse = (text: string) => writeFileSync(join(wang, "hooks", "pre-receive"), `#!/bin/sh\necho "${text}"\nexit 1\n`, { mode: 0o755 });
/** Git as the executor starts it: the caller's account folder is all it has. */
const executed: typeof executor.collectedExecution = async (ctx, call, _command, _method, _signal, start) => {
  await start(call.cwd);
  calls.push({ user: ctx.userId, argv: call.args });
  const home = accountHome(app, ctx.userId);
  const { PATH, Path, SystemRoot, TEMP } = process.env;
  return { shared: true, child: spawn("git", call.args, { cwd: call.cwd, env: { PATH: PATH ?? Path, SystemRoot, TEMP, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }) };
};

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omem-own-push-")));
  app = await testApp();
  calls = [];
  root = join(base, "repo");
  mkdirSync(root);
  g(root, "init", "-q", "-b", "main");
  const main = commit(root, "a.txt");
  await createSpace(app, { id: "jia", name: "项目甲", kind: "project" });
  await createSpace(app, { id: "shop", name: "商城", kind: "repo", rootPath: root, parentId: "jia" });
  await saveRole(app, { id: "dev", name: "开发", scope: "global", permissions: ["code.delegate"] });
  await createUser(app, { id: "wang", name: "小王", email: "wang@example.com" });
  await createUser(app, { id: "lin", name: "小林" });
  await createUser(app, { id: "zhao", name: "小赵", role: "dev" });
  await addMember(app, "jia", "wang", "editor");
  await addMember(app, "jia", "lin", "manager");
  await addMember(app, "jia", "zhao", "reader");
  // Both copies start alike; this machine's then has a commit of its own on main, which nothing here may ever pick up.
  wang = join(accountHome(app, "wang"), "remote", "team", "shop.git");
  host = join(base, "host", "team", "shop.git");
  for (const remote of [wang, host]) { mkdirSync(dirname(remote), { recursive: true }); g(base, "clone", "-q", "--bare", "--template=", root, remote); mkdirSync(join(remote, "hooks")); }
  hostMain = theirs(host, "main", "only on this machine's login");
  g(root, "remote", "add", "origin", REMOTE);
  g(root, "update-ref", "refs/remotes/origin/main", main);
  writeFileSync(join(base, "host.gitconfig"), `[user]\n\tname = 主人\n\temail = owner@example.com\n[url "${slash(join(base, "host"))}/"]\n\tinsteadOf = https://git.example.com/\n\tinsteadOf = git@git.example.com:\n`);
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(base, "host.gitconfig"));
  gitconfig(["https://git.example.com/", "git@git.example.com:"], join(accountHome(app, "wang"), "remote"));
  check.mockReset().mockResolvedValue({ state: "ok" });
  // What his own login does and what is missing without one; the owner's Git standing in has its own cases below.
  app.config.credentials.ownerGit = false;
  setSandboxSupportForTests({ ok: true, bwrap: "fixture" });
  vi.spyOn(executor, "collectedExecution").mockImplementation(executed);
}, 60_000);
afterEach(async () => {
  for (const drop of drops.splice(0)) drop();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setSandboxSupportForTests(undefined);
  await server?.close();
  server = undefined;
  await app.events.emit("close");
  app.db.close();
  for (const dir of [app.home, base]) rmSync(dir, { recursive: true, force: true });
});

const as = async (user: string, method: "GET" | "POST", url: string, payload?: object) => {
  server ??= await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  return server.inject({ method, url, payload, headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` } });
};
/** A finished round of `user`'s with one commit on its work branch, in a lent workspace. */
async function delegation(user = "wang", input: Record<string, unknown> = {}) {
  const r = await createCodeRound(app, { kind: "code", userId: user, spaceId: "jia", title: "修正退款", input: { task: "修正退款", repos: ["shop"], ...input } });
  const path = join(app.runsDir, r.id, "work", "shop"), branch = `feat/${r.id}`;
  const start = tip(root, "refs/remotes/origin/main");
  g(root, "branch", branch, start);
  const slot = (await leaseWorkspace(app, await getSpace(app, "shop"), r.id, path, () => {}))!.path;
  git(slot, ["checkout", "-q", branch]);
  writeFileSync(join(slot, "b.txt"), "b\n");
  const wt: WorktreeRef = { space: "shop", path, slot, branch, targetBranch: branch, base: start, start, commits: true, newBranch: true, cutFrom: "main" };
  settleRound(root, wt, "修正退款");
  await setRunOutput(app, r.id, { worktrees: [wt], verdict: "approved", reviewStage: "done" });
  await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
  return { id: r.id, wt, branch, head: tip(root, `refs/heads/${branch}`) };
}
const audits = async (action: string) => (await all<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action = ? order by rowid", action)).map(r => ({ actor: r.actor, ...JSON.parse(r.detail) }));
/** This machine's login was not used: its copy got nothing, and nothing came from it. */
function hostUntouched(branch: string) {
  expect(g(host, "for-each-ref", "--format=%(refname)").split("\n")).toEqual(["refs/heads/main"]);
  expect(tip(root, "refs/remotes/origin/main")).not.toBe(hostMain);
  expect(tip(root, `refs/remotes/origin/${branch}`)).not.toBe(hostMain);
}

describe("只凭空间角色交办的，用发起人自己的 Git", () => {
  it("可看自己的分支，改名、确认和推送逐项授权，撤销立即生效", async () => {
    await plugin();
    await logIn();
    const d = await delegation();
    const grant = async (cap: string) => sql(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('wang',?,'space','shop','allow',?,'owner')", cap, new Date().toISOString());
    const tool = (name: string, args: object, userId = "wang") => callTool({ app, userId, runId: null, spaceId: "shop", spaces: ["shop"], tools: null, actor: "agent" },
      name, { run_id: d.id, ...args });
    const read = await tool("code_branch", { action: "status" });
    expect(read.isError, read.text).toBe(false);
    expect(JSON.parse(read.text)[0]).not.toHaveProperty("root");
    expect((await tool("code_branch", { action: "status" }, "lin")).isError).toBe(true);
    const rename = { action: "rename", name: "feat/member-change" };
    expect((await tool("code_branch", rename)).isError).toBe(true);
    await grant("coding.branches.edit");
    expect((await tool("code_branch", rename)).isError).toBe(false);
    await grant("coding.apply");
    expect((await tool("apply_code_run", {})).isError).toBe(true);
    expect(calls).toEqual([]);
    await grant("coding.push");
    expect((await tool("apply_code_run", { force: true })).isError).toBe(true);
    await sql(app.db, "update member_capability_overrides set revoked=1 where user_id='wang' and capability='coding.push'");
    expect((await tool("apply_code_run", {})).isError).toBe(true);
    expect(calls).toEqual([]);
    await sql(app.db, "update member_capability_overrides set revoked=0 where user_id='wang' and capability='coding.push'");
    const sent = await tool("apply_code_run", {});
    expect(sent.isError, sent.text).toBe(false);
    expect(tip(wang, "refs/heads/feat/member-change")).toBe(d.head);
    expect(calls.every(c => c.user === "wang")).toBe(true);
    hostUntouched("feat/member-change");
  });

  it("小王确认推送：远端收到的是他的登录，提交也是他的，写审计和运行事件；仓库的配置不变", async () => {
    await plugin();
    await logIn();
    const d = await delegation(), before = g(root, "config", "--get-regexp", "^(remote|url|user)\\.");
    const attempt = await callTool({ app, userId: "wang", runId: null, spaceId: "shop", spaces: ["shop"], tools: null, actor: "agent" },
      "apply_code_run", { run_id: d.id });
    expect(attempt.isError).toBe(true);
    expect(attempt.deniedCapability).toBe("coding.apply");
    expect(calls).toEqual([]);
    const res = await as("wang", "POST", `/api/runs/${d.id}/apply`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe(d.head);
    expect(calls.map(c => [c.user, c.argv[0]])).toEqual([["wang", "fetch"], ["wang", "push"]]);
    hostUntouched(d.branch);
    expect(g(wang, "log", "-1", "--format=%an <%ae> %cn <%ce>", d.branch)).toBe("小王 <wang@example.com> 小王 <wang@example.com>");
    expect(await audits("code.push")).toMatchObject([{ actor: "wang", holder: "wang", credential: "corp:git", space: "shop", repository: REMOTE, branch: d.branch, commit: d.head, result: "ok" }]);
    expect((await runEvents(app, d.id)).map(e => (e.data as { text?: string }).text)).toContain(`用小王自己的 Git 推送 shop 的 ${d.branch}（${d.head.slice(0, 8)}）`);
    // As a push of this machine's leaves it: known here as pushed, with the branch's upstream set.
    expect(tip(root, `refs/remotes/origin/${d.branch}`)).toBe(d.head);
    expect(g(root, "config", "--get-regexp", "^(remote|url|user)\\.")).toBe(before);
    expect((await branchStatus(app, d.id))[0]).toMatchObject({ pushed: true, ahead: 0, login: { by: "小王", state: "ready" } });
  }, 120_000);

  it("没登录：不推、什么都没动，说明去哪登；卡片还能再点，登录后再点就推上去", async () => {
    await plugin();
    const d = await delegation();
    expect((await branchStatus(app, d.id))[0].login).toMatchObject({ state: "missing", host: "git.example.com", kind: "corp:git", name: "公司 Git", by: "小王" });
    const ask = await askConfirm(app, await getRun(app, d.id), null, "做完了", "一个提交");
    expect(ask.question).toContain("确认后用小王自己的 Git 推到 origin");
    expect(ask.question).toMatch(/推送前要先登录 Git：到账号页登录「公司 Git」（git\.example\.com）.*#\/account\?login=corp%3Agit/);
    const why = /^推送前要先登录 Git：到账号页登录「公司 Git」（git\.example\.com），登录好了再点一次就能推$/;
    await expect(answerAsk(app, ask.id, { choice: 0, by: "wang" })).rejects.toThrow(why);
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    const refused = await as("wang", "POST", `/api/runs/${d.id}/apply`, { squash: "压缩" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(why);
    expect(tip(root, `refs/heads/${d.branch}`)).toBe(d.head);
    expect((await getRun(app, d.id)).output.appliedAt).toBeUndefined();
    expect(calls).toEqual([]);
    await logIn();
    await answerAsk(app, ask.id, { choice: 0, by: "wang" });
    await vi.waitFor(async () => expect((await getAsk(app, ask.id)).result).toBe(`已用小王自己的 Git 推送到 ${d.branch}，工作区已归还。`), { timeout: 60_000, interval: 100 });
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe(d.head);
    hostUntouched(d.branch);
  }, 120_000);

  it("登录过期、没有能登这个主机的插件、远端拒绝、起不了沙箱：说明各不相同，都不退回这台机器的登录", async () => {
    const d = await delegation();
    const push = async () => { const r = await as("wang", "POST", `/api/runs/${d.id}/apply`, {}); expect(r.statusCode).toBe(409); return r.json().error as string; };
    expect(await push()).toBe("这台机器上还没有能让成员自己登录 git.example.com 的插件，请 omem 的主人处理");
    // A plugin for another host does not count, whatever 小王 is logged in to there.
    await plugin({ hosts: ["*.example.org"] });
    await logIn();
    expect(await push()).toContain("还没有能让成员自己登录 git.example.com 的插件");
    drops.pop()!();
    await plugin();
    refuse("no write access");
    expect(await push()).toMatch(/推送 shop 的 feat\/\S+ 失败：git\.example\.com 拒绝了：你的账号没有这个仓库的写权限，可以到 https:\/\/git\.example\.com\/apply 申请\n[\s\S]*no write access/);
    refuse("branch names need a ticket");
    const other = await push();
    expect(other).toMatch(/推送 shop 的 feat\/\S+ 失败：[\s\S]*branch names need a ticket/);
    // What an agent would be told to do about it is not for the person reading this.
    expect(other).not.toContain("report_command_trouble");
    refuse("login expired");
    check.mockResolvedValue({ state: "expired" });
    expect(await push()).toMatch(/你的 Git 登录「公司 Git」（git\.example\.com）过期了，到账号页重新登录，再点一次就能推/);
    expect((await credentialHold(app, "wang", "corp:git")).state).toBe("expired");
    await logIn();
    setSandboxSupportForTests({ ok: false, reason: "测试机" });
    expect(await push()).toMatch(/现在起不了沙箱，用不了你的 Git 登录/);
    expect((await audits("code.push")).map(a => a.result)).toEqual(["denied", "failed", "expired"]);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe("");
    expect(tip(root, `refs/remotes/origin/${d.branch}`)).toBe("");
    hostUntouched(d.branch);
  }, 120_000);

  it("推送前的拉取、开工、看差异、收尾核对都走他的登录；没登录就用本机已有的，不拦开工", async () => {
    await plugin();
    const d = await delegation();
    // A colleague's commits on his side of git.example.com.
    const newMain = theirs(wang, "main", "colleague");
    const repo = await getSpace(app, "shop"), said: string[] = [];
    const starting = async () => gentle(await remoteOf(app, d.id), text => said.push(text));
    const old = await planBranch(repo, "r_a", { name: "feat/a" }, await starting());
    expect(old.base).toBe(d.wt.base);
    expect(said).toEqual(["没有从 origin 更新 main，按这台机器已有的版本继续：要用你自己的 Git 登录，到账号页登录「公司 Git」（git.example.com）"]);
    expect(calls).toEqual([]);
    await logIn();
    expect((await planBranch(repo, "r_b", { name: "feat/b" }, await starting())).base).toBe(newMain);
    expect(tip(root, "refs/remotes/origin/main")).toBe(newMain);
    // Viewing the work against origin/main: his login for him only.
    const seen = calls.length, wts = (await getRun(app, d.id)).output.worktrees as WorktreeRef[];
    await workPatches(app, d.id, wts, { base: "origin/main", userId: "lin" });
    expect(calls.length).toBe(seen);
    await workPatches(app, d.id, wts, { base: "origin/main", userId: "wang" });
    expect(calls.length).toBe(seen + 1);
    // Somebody pushed to the work branch meanwhile: the fetch before the push sees it, and the push stops.
    theirs(wang, d.branch, "colleague's own change");
    await expect(applyCodeRun(app, d.id)).rejects.toThrow(/有本地没有的改动.*colleague's own change/);
    // Pushed by his own agent, say: the hourly look finds the branch there.
    g(root, "push", "-q", "-f", wang, `${d.head}:refs/heads/${d.branch}`);
    const past = new Date(Date.now() - 5 * 3600_000).toISOString();
    await sql(app.db, "update runs set created_at = ?, finished_at = ? where id = ?", past, past, d.id);
    expect((await settleCodeWorks(app)).pushed).toEqual([d.id]);
    expect(new Set(calls.map(c => c.user))).toEqual(new Set(["wang"]));
    hostUntouched(d.branch);
  }, 120_000);

  it("要求同步别的分支：没登录就停下说明，登录后用他的登录拉来合进工作分支", async () => {
    await plugin();
    const d = await delegation(), slot = d.wt.slot!, newMain = theirs(wang, "main", "colleague");
    const run = await getRun(app, d.id), trees = run.output.worktrees as WorktreeRef[];
    const sync = async () => {
      await queueBranchSync(app, run, ["shop"], { onto: "origin/main" });
      return runQueuedBranchSync({ app, run, trees, roots: new Map([["shop", root]]), event: () => {}, conflictText: () => "" }, () => async () => {});
    };
    await expect(sync()).rejects.toThrow("更新基准分支 origin/main 失败：要用你自己的 Git 登录，到账号页登录「公司 Git」（git.example.com）");
    expect(calls).toEqual([]);
    await logIn();
    expect(await sync()).toBeNull();
    expect(calls.map(c => [c.user, c.argv[0]])).toEqual([["wang", "fetch"]]);
    expect(git(slot, ["merge-base", "--is-ancestor", newMain, "HEAD"]).ok).toBe(true);
    // The merge commit the host made is his as well.
    expect(g(slot, "log", "-1", "--format=%an <%ae>")).toBe("小王 <wang@example.com>");
    hostUntouched(d.branch);
  }, 120_000);

  it("确认之后在接收目录里再提交、推到别的分支，也是他的名字和登录", async () => {
    await plugin();
    await logIn();
    const d = await delegation();
    g(root, "checkout", "-q", d.branch);
    await applyCodeRun(app, d.id);
    writeFileSync(join(root, "later.txt"), "later\n");
    g(root, "add", "later.txt");
    const { state } = (await as("wang", "GET", `/api/runs/${d.id}/git?space=shop`)).json();
    const act = (user: string) => as(user, "POST", `/api/runs/${d.id}/git`, { space: "shop", action: "commit_push", message: "补一处", branch: "review/refund", expected_state: state });
    expect((await act(OWNER)).statusCode).toBe(403);
    expect((await act("wang")).json()).toMatchObject({ ok: true, pushed: true, to: "review/refund" });
    expect(g(wang, "log", "-1", "--format=%s %ae", "review/refund")).toBe("补一处 wang@example.com");
    hostUntouched("review/refund");
  }, 120_000);

  it("CI 修完自动再推，用的也是他的登录", async () => {
    await plugin();
    await logIn();
    app.config.agents.codeCi.enabled = true;
    app.config.agents.codeCi.redeliver = "auto";
    const first = await delegation();
    await applyCodeRun(app, first.id);
    const fix = await delegation("wang", { ciOf: first.id, executor: "sandbox" });
    calls = [];
    expect(await afterWorkCompleted(app, fix.id)).toBe("confirmed");
    expect(tip(wang, `refs/heads/${fix.branch}`)).toBe(fix.head);
    expect(calls.map(c => [c.user, c.argv[0]])).toEqual([["wang", "fetch"], ["wang", "push"]]);
    hostUntouched(fix.branch);
  }, 120_000);

  it("别人不能替他推：空间管理者、有全局权限的成员、主人都不行", async () => {
    await plugin();
    await logIn();
    const d = await delegation();
    expect((await as("lin", "POST", `/api/runs/${d.id}/apply`, {})).statusCode).toBe(404);
    for (const token of ["zhao", OWNER]) {
      const r = await as(token, "POST", `/api/runs/${d.id}/apply`, {});
      expect(r.statusCode, token).toBe(403);
      expect(r.json().error).toBe("这次交办以小王的名义推送，只能由小王自己确认");
    }
    const ask = await askConfirm(app, await getRun(app, d.id), null, "做完了", "一个提交");
    await expect(answerAsk(app, ask.id, { choice: 0, by: "lin" })).rejects.toThrow();
    expect(calls).toEqual([]);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe("");
    hostUntouched(d.branch);
  }, 120_000);

  it("主人和有全局权限的成员照旧用这台机器的登录", async () => {
    await plugin();
    await logIn();
    for (const user of ["zhao", OWNER]) {
      const d = await delegation(user);
      expect((await branchStatus(app, d.id))[0].login).toBeNull();
      expect((await as(user, "POST", `/api/runs/${d.id}/apply`, {})).statusCode).toBe(200);
      expect(tip(host, `refs/heads/${d.branch}`)).toBe(d.head);
      expect(g(host, "log", "-1", "--format=%ae", d.branch)).toBe("owner@example.com");
    }
    expect(calls).toEqual([]);
    expect(await audits("code.push")).toEqual([]);
  }, 120_000);

  it("提交用他自己的姓名邮箱：工作区里宿主做的提交、压缩；取不到邮箱时和以前一样", async () => {
    const d = await delegation();
    expect(g(root, "log", "-1", "--format=%an <%ae>", d.branch)).toBe("小王 <wang@example.com>");
    await sql(app.db, "update users set email = null where id = 'wang'");
    expect(g(root, "log", "-1", "--format=%an <%ae>", (await delegation()).branch)).toBe("主人 <owner@example.com>");
  }, 120_000);

  it("评审他自己的分支不算别人的改动，主人评审它才算", async () => {
    const d = await delegation();
    const review = async (userId: string) => {
      const r = await createRun(app, { kind: "code", userId, spaceId: "jia", title: "评审", input: { task: "评审", repos: ["shop"], branches: { shop: { branch: d.branch } }, executor: userId === "wang" ? "sandbox" : "host" } });
      await setRunOutput(app, r.id, { worktrees: [{ space: "shop", path: root, branch: "", base: d.wt.base, ref: d.branch, tip: d.head }] });
      return othersReviewOf(app, await getRun(app, r.id) as Run);
    };
    expect(await review("wang")).toBe(false);
    expect(await review(OWNER)).toBe(true);
  }, 120_000);
});

describe("没有自己的 Git 登录时用本人的（credentials.ownerGit）", () => {
  const owner = () => nameForOthers(app, OWNER);
  beforeEach(async () => { app.config.credentials.ownerGit = true; await plugin(); });

  it("助手有推送权也要持有人确认借用登录，确认后再次验权", async () => {
    const d = await delegation();
    app.config.approvals.waitSeconds = 0;
    for (const cap of ["coding.apply", "coding.push"]) await sql(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('wang',?,'space','shop','allow',?,'owner')", cap, new Date().toISOString());
    const send = () => callTool({ app, userId: "wang", actor: "agent", spaceId: "shop", spaces: ["shop"], runId: null, tools: null }, "apply_code_run", { run_id: d.id });
    const { listAsks } = await import("../../../../src/kernel/asks/asks.ts");
    const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).find(a => a.tool === "apply_code_run")!;
    expect((await send()).text).toContain("批准");
    expect(tip(host, `refs/heads/${d.branch}`)).toBe("");
    const ask = await pending();
    await expect(answerAsk(app, ask.id, { by: "wang", approved: true })).rejects.toThrow();
    await sql(app.db, "update member_capability_overrides set revoked=1 where user_id='wang' and capability='coding.push'");
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toContain("失败");
    expect(tip(host, `refs/heads/${d.branch}`)).toBe("");
    await sql(app.db, "update member_capability_overrides set revoked=0 where user_id='wang' and capability='coding.push'");
    expect((await send()).text).toContain("批准");
    const sent = await answerAsk(app, (await pending()).id, { by: "owner", approved: true });
    expect(sent.result).toContain("已确认");
    expect(tip(host, `refs/heads/${d.branch}`)).toBe(d.head);
  });

  it("推送走这台机器的 Git，提交仍是他的名字，只有他自己能确认；写审计和运行事件", async () => {
    const d = await delegation();
    expect((await branchStatus(app, d.id))[0].login).toMatchObject({ state: "ready", by: "小王", lent: await owner(), text: "" });
    const ask = await askConfirm(app, await getRun(app, d.id), null, "做完了", "一个提交");
    expect(ask.question).toContain(`确认后用${await owner()}的 Git（提交署小王的名）推到 origin`);
    expect(ask.question).not.toContain("要先登录 Git");
    expect((await as("zhao", "POST", `/api/runs/${d.id}/apply`, {})).statusCode).toBe(403);
    const res = await as("wang", "POST", `/api/runs/${d.id}/apply`, {});
    expect(res.statusCode, res.body).toBe(200);
    expect(tip(host, `refs/heads/${d.branch}`)).toBe(d.head);
    expect(g(host, "log", "-1", "--format=%an <%ae> %cn <%ce>", d.branch)).toBe("小王 <wang@example.com> 小王 <wang@example.com>");
    expect(calls).toEqual([]);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe("");
    expect(await audits("code.push")).toMatchObject([{ actor: "wang", holder: OWNER, space: "shop", repository: REMOTE, branch: d.branch, commit: d.head, result: "ok" }]);
    expect((await audits("credentials.git")).every(a => a.actor === "wang" && a.holder === OWNER)).toBe(true);
    expect((await runEvents(app, d.id)).map(e => (e.data as { text?: string }).text)).toContain(`用${await owner()}的 Git 推送 shop 的 ${d.branch}（${d.head.slice(0, 8)}），提交署小王的名`);
  }, 120_000);

  it("默认分支不直接推；仓库自带的钩子不在这台机器上跑", async () => {
    const d = await delegation(), hooks = join(base, "hooks"), ran = join(base, "hook-ran");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\necho ran > '${slash(ran)}'\n`, { mode: 0o755 });
    g(root, "config", "core.hooksPath", slash(hooks));
    const remote = await remoteOf(app, d.id), what = { space: "shop", commit: d.head, lease: [] };
    expect(await remote.push(root, { ...what, branch: "main" })).toMatchObject({ ok: false, stderr: expect.stringContaining("不能直接推到默认分支 main") });
    expect(tip(host, "refs/heads/main")).toBe(hostMain);
    expect(await remote.push(root, { ...what, branch: "review/refund" })).toMatchObject({ ok: true });
    expect(existsSync(ran)).toBe(false);
  }, 120_000);

  it("他登录了自己的 Git 就用他自己的", async () => {
    await logIn();
    const d = await delegation();
    expect((await branchStatus(app, d.id))[0].login?.lent).toBeUndefined();
    expect((await as("wang", "POST", `/api/runs/${d.id}/apply`, {})).statusCode).toBe(200);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe(d.head);
    hostUntouched(d.branch);
  }, 120_000);

  it("开关关了、不直接借、没分享给他、账号要求隔离、所有沙箱都限出网：照旧要他自己登录", async () => {
    const d = await delegation(), state = async () => (await branchStatus(app, d.id))[0].login?.state, { credentials, agents, security } = app.config;
    expect(await state()).toBe("ready");
    credentials.ownerGit = false;
    expect(await state()).toBe("missing");
    credentials.ownerGit = true;
    for (const lending of ["confirm", "off"] as const) { credentials.lending = lending; expect(await state(), lending).toBe("missing"); }
    credentials.lending = "auto";
    await setCredentialSharing(app, OWNER, "corp:git", { scope: "members", members: ["lin"] });
    expect(await state()).toBe("missing");
    await setCredentialSharing(app, OWNER, "corp:git", { scope: "members", members: ["lin", "wang"] });
    expect(await state()).toBe("ready");
    agents.accountIsolation = "require";
    expect(await state()).toBe("missing");
    agents.accountIsolation = "prefer";
    security.egress.mode = "all-sandboxed";
    expect(await state()).toBe("missing");
  }, 120_000);
});

it("远端地址按仓库记的给，不带这台机器的登录；只有本机配置认得的缩写才先展开", () => {
  const at = (url: string) => { g(root, "remote", "set-url", "origin", url); return remoteAddress(root, "origin", true); };
  expect(at(REMOTE)).toBe(REMOTE);
  expect(at("git@git.example.com:team/shop.git")).toBe("git@git.example.com:team/shop.git");
  expect(at("https://me:secret@git.example.com/team/shop.git")).toBe(REMOTE);
  expect(at("https://token@git.example.com/team/shop.git")).toBe(REMOTE);
  expect(at("ssh://git@git.example.com:2222/team/shop.git")).toBe("ssh://git@git.example.com:2222/team/shop.git");
  writeFileSync(join(base, "host.gitconfig"), '[url "https://me:secret@git.example.com/"]\n\tinsteadOf = ex:\n');
  expect(at("ex:team/shop.git")).toBe(REMOTE);
  expect(remoteAddress(root, "nope", true)).toBeNull();
  g(root, "remote", "set-url", "--push", "origin", "git@git.example.com:team/push.git");
  expect([remoteAddress(root, "origin", true), remoteAddress(root, "origin", false)]).toEqual(["git@git.example.com:team/push.git", REMOTE]);
});

/** The executor itself: his login files, the borrowed objects read-only, packs taken back. The remote lies in a folder his login declares. */
describe.skipIf(!real.ok)("真沙箱 " + (real.reason ?? ""), () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    setSandboxSupportForTests(undefined);
    await plugin({ state: ["remote"] });
    await logIn();
  });

  it("拉取和推送都在执行器里用他的登录做，远端地址是 SSH 形式也一样", async () => {
    g(root, "remote", "set-url", "origin", "git@git.example.com:team/shop.git");
    const d = await delegation(), newMain = theirs(wang, "main", "colleague");
    const fetched = await (await remoteOf(app, d.id)).fetch(root, "main");
    expect(fetched.ok, fetched.stderr).toBe(true);
    expect(tip(root, "refs/remotes/origin/main")).toBe(newMain);
    await applyCodeRun(app, d.id);
    expect(tip(wang, `refs/heads/${d.branch}`)).toBe(d.head);
    hostUntouched(d.branch);
  }, 120_000);

  it("沙箱里的提交和宿主替它收的提交都是他的，邮箱以他 Git 登录写的为准", async () => {
    writeFileSync(join(accountHome(app, "wang"), ".gitconfig"), "[user]\n\tname = wang\n\temail = wang@git.example.com\n");
    const d = await delegation(), slot = realpathSync(d.wt.slot!);
    git(slot, ["checkout", "-q", d.branch]);
    const mount = await memberGitMount(app, d.id, "shop", slot, realpathSync(join(root, ".git")), d.branch);
    expect(g(root, `--git-dir=${mount.dir}`, "config", "--file", join(mount.dir, "config"), "user.email")).toBe("wang@git.example.com");
    expect(g(root, "log", "-1", "--format=%an <%ae>", d.branch)).toBe("wang <wang@git.example.com>");
  }, 120_000);
});

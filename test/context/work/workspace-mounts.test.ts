import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import { accountMountPlan, shownIn } from "../../../src/kernel/agent/sandbox/mount-plan.ts";
import { accountOf, sandboxCommand, sandboxSupport, setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { shortPath } from "../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { reviewRound } from "../../../src/loops/coding/review/review-chain.ts";
import { runCheck, snapshot } from "../../../src/loops/coding/branch/code-overlap.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { registerRound, dispatchTasks, joinHelpers } from "../../../src/loops/coding/code-helpers.ts";
import { placeOnBranch, temporaryWorkBranch } from "../../../src/loops/coding/branch/code-branch.ts";
import { finishSync } from "../../../src/loops/coding/branch/code-sync.ts";
import { inspectUnreceivedMemberGit, receiveMemberGit } from "../../../src/kernel/agent/git/member-git.ts";
import { addTask, commitTask, getTask, settleCodingRound, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun, runUser, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { leaseWorkspace, workspaceMounts } from "../../../src/loops/coding/branch/workspaces.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { createUser, addMember } from "../../../src/core/users.ts";
import { createSpace, getSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";
import { run as dbRun } from "../../../src/core/db.ts";

const app = await testApp();
afterAll(() => {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function repository(id: string) {
  const root = mkdtempSync(join(app.home, "repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "init", "--allow-empty");
  await createSpace(app, { id, name: id, kind: "repo", rootPath: root });
  return { id, root, git };
}

const a = await repository("web");
const b = await repository("api");
async function leased(run: string, repo = a) {
  const path = join(app.runsDir, run, "work", repo.id);
  const slot = (await leaseWorkspace(app, await getSpace(app, repo.id), run, path, () => {}))!.path;
  return { space: repo.id, path, slot, commits: true };
}
const lead = await leased("lead");
const helper = await leased("helper");
const helperApi = await leased("helper", b);
const group = dirname(lead.path);
const inline = { space: b.id, path: join(group, b.id), commits: true };
b.git("worktree", "add", "-q", "--detach", inline.path);

describe("delegation sandbox mounts", () => {
  it.skipIf(process.platform === "win32")("prepares all assigned worktrees and artifacts before writing the turn's sandbox instructions", async () => {
    const settings = app.config.agents.ownSandbox;
    const baseUrl = app.baseUrl;
    app.baseUrl = "http://127.0.0.1:1";
    const home = mkdtempSync(join(tmpdir(), "fixture-home-"));
    vi.stubEnv("HOME", home);
    setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
    app.config.agents.ownSandbox = { mode: "require", writable: [], hidden: [] };
    const inbox = join(app.home, "artifacts", "inbox", "fixture");
    try {
      const prep = await runner.prepareRun(app, { actor: { role: "coder" }, spaceId: a.id, runId: null, cwd: group,
        profile: agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/true" }),
        worktrees: [lead, inline].map(tree => ({ ...tree, branch: "fixture", base: "HEAD" })), inbox });
      try {
        const box = prep.isolation.box!;
        expect(prep.workspace).toBe(box.plan);
        expect(box.plan.rw).toEqual(expect.arrayContaining([realpathSync(lead.slot), realpathSync(inline.path)]));
        expect(box.plan.rw).not.toContain(realpathSync(group));
        for (const path of box.plan.rw) expect(runner.turnHeader(prep)).toContain(shortPath(path, box.home));
        expect(prep.system).not.toContain(prep.isolation.note);
        expect(box.plan.links).toEqual((await workspaceMounts(app, [lead, inline]))!.links);
        expect(prep.mcp.env?.OMEM_ARTIFACTS).toBe(inbox);
      } finally { await revokeToolToken(prep.token); }
    } finally {
      app.config.agents.ownSandbox = settings;
      app.baseUrl = baseUrl;
      vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("limits discovered review worktrees to the owner sandbox's read-only mounts", async () => {
    const userId = "review-member";
    const role = await saveRole(app, { name: "review-developer", scope: "global", permissions: ["code.delegate"] });
    const member = await createUser(app, { id: userId, name: "成员", role: role.id });
    for (const space of [a, b]) await addMember(app, space.id, member.id, "manager");
    const code = await createRun(app, { kind: "code", userId, spaceId: a.id, title: "多仓交办", input: {} });
    const trees = [await leased(code.id, a), await leased(code.id, b)];
    await setRunOutput(app, code.id, { worktrees: trees });
    const profile = agentProfileSchema.parse({ id: "review-fixture", source: "claude", transport: "acp", command: process.execPath });
    const home = join(app.home, "accounts", userId, "home");
    mkdirSync(home, { recursive: true });
    await dbRun(app.db, "insert into kv(key,value) values(?,?)", "agent_account:" + userId + ":claude", JSON.stringify({ state: "logged-in" }));
    const baseUrl = app.baseUrl;
    const settings = app.config.agents.ownSandbox;
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(profile);
    setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "fixture", stopReason: "end_turn" });
    try {
      for (const actor of [userId, "owner"]) {
        const review = await createRun(app, { kind: "review", userId: actor, spaceId: a.id, title: "评审", input: { codeRunId: code.id } });
        const cwd = actor === userId ? dirname(trees[0].path) : join(app.runsDir, review.id, "snap");
        mkdirSync(cwd, { recursive: true });
        app.config.agents.ownSandbox = { mode: actor === userId ? "off" : "require", writable: [], hidden: [] };
        await runner.runRole(app, { role: "reviewer", reviewCheck: true, runId: review.id, spaceId: a.id, profileId: profile.id, cwd, task: "评审这两个仓库" });
        const [, selected, req] = backend.mock.calls.at(-1)!;
        if (actor === userId) {
          const account = accountOf(selected)!;
          expect(account.home).toBe(home);
          const command = { file: process.execPath, prefix: [] };
          const { plan } = accountMountPlan(command, [], {}, cwd, account, req.workspace);
          const visible = shownIn(plan);
          expect(req.ownSandbox).toBeUndefined();
          expect(visible(plan.cwd)).toBe(true);
          for (const tree of trees) expect(visible(realpathSync(tree.slot))).toBe(false);
          // Rendering bubblewrap arguments also inspects the host's Linux login paths under /run.
          if (process.platform === "linux") {
            const { args } = sandboxCommand(command, [], {}, cwd, account, req.workspace);
            expect(args).toContain(cwd);
            for (const tree of trees) expect(args).not.toContain(tree.slot);
          }
        } else {
          expect(req.ownSandbox!.plan.rw).toContain(cwd);
          for (const tree of trees) {
            expect(req.ownSandbox!.plan.ro).toContain(tree.slot);
            expect(req.ownSandbox!.plan.rw).not.toContain(tree.slot);
          }
        }
      }
    } finally {
      backend.mockRestore(); setSandboxSupportForTests(undefined);
      app.config.agents.profiles.pop(); app.config.agents.ownSandbox = settings; app.baseUrl = baseUrl;
    }
  });

  it.skipIf(!sandboxSupport().ok)("reviews mixed member checkouts read-only and runs tests in the private snapshot", async () => {
    const member = await createUser(app, { id: "mixed-review", name: "成员", role: (await saveRole(app, {
      name: "mixed-reviewer", scope: "global", permissions: ["code.delegate"],
    })).id });
    for (const repo of [a, b]) await addMember(app, repo.id, member.id, "manager");
    const profile = agentProfileSchema.parse({ id: "mixed-fixture", source: "claude", transport: "acp", command: process.execPath });
    app.config.agents.profiles.push(profile);
    mkdirSync(join(app.home, "accounts", member.id, "home"), { recursive: true });
    await dbRun(app.db, "insert into kv(key,value) values(?,?)", "agent_account:" + member.id + ":claude", JSON.stringify({ state: "logged-in" }));
    const code = await createRun(app, { kind: "code", spaceId: a.id, userId: member.id, title: "评审", input: {
      task: "核对两个仓库", reviewExecution: { profile: profile.id, source: "user", reason: "指定替身" }, roundReview: { split: false },
    } });
    const pool = await leased(code.id);
    const parent = dirname(pool.path);
    const direct = { space: b.id, path: join(parent, b.id) };
    b.git("worktree", "add", "-q", "--detach", direct.path);
    const trees = [pool, direct].map(t => ({ ...t, branch: "", base: "HEAD" }));
    await setRunOutput(app, code.id, { worktrees: trees, repos: trees.map(t => ({ space: t.space, diffStat: "", diffBytes: 0, check: null })),
      reviewPlan: { checks: ["reviewer"], reasons: [], maxRounds: 1, metrics: {} } });
    const review = await createRun(app, { kind: "review", parentId: code.id, userId: member.id, spaceId: a.id, title: "评审", input: { codeRunId: code.id } });
    const rc = { runId: review.id, signal: new AbortController().signal, event() {} };
    const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "结论：通过", agent: "fixture", stopReason: "end_turn" });
    const baseUrl = app.baseUrl;
    app.baseUrl = "http://127.0.0.1:1";
    const snap = await snapshot(trees, join(app.runsDir, review.id, "snap"));
    // The member's own sessions (review-lead's ruling after the checks runs on its own profile).
    const memberCall = () => backend.mock.calls.filter((c) => accountOf(c[1])?.userId === member.id).at(-1)!;
    const probe = (cwd: string, script: string) => {
      const [, selected, req] = memberCall();
      expect(req.cwd).toBe(cwd);
      expect(accountOf(selected)?.userId).toBe(member.id);
      const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", script, "sh", pool.path, direct.path],
        {}, cwd, accountOf(selected)!, req.workspace);
      execFileSync(cmd.file, cmd.args, { env: cmd.env });
    };
    try {
      await reviewRound(app, code.id, rc, { task: { split: false, tasks: () => "", session: () => undefined, onSession() {} } });
      probe(parent, 'for tree in "$1" "$2"; do git -C "$tree" rev-parse HEAD; if touch "$tree/probe"; then exit 1; fi; done');
      expect(memberCall()[2].workspace!.rw).not.toContain(parent);
      await runCheck(app, code.id, "reviewer", { ...rc, run: code, task: "在快照里测试", cwd: snap.cwd,
        spaces: [a.id, b.id], indexed: [], onEvent() {} });
      probe(snap.cwd, 'touch web/probe api/probe && test ! -e "$1/probe" && test ! -e "$2/probe"');
    } finally {
      await snap.release(); backend.mockRestore(); app.config.agents.profiles.pop(); app.baseUrl = baseUrl;
    }
  });

  it.skipIf(!sandboxSupport().ok).for(["acp", "claude-cli"] as const)("sends the current mounts on resumed %s turns", { timeout: 30_000 }, async (transport, { signal, onTestFinished }) => {
    const profile = agentProfileSchema.parse({ id: "resume-fixture", transport, command: process.execPath,
      args: [resolve(transport === "acp" ? "test/fake-acp-agent.ts" : "test/fake-claude-cli.ts")], env: { FAKE_MODE: "echo" } });
    const baseUrl = app.baseUrl, settings = app.config.agents.ownSandbox;
    const home = mkdtempSync(join(tmpdir(), "turn-home-"));
    vi.stubEnv("HOME", home);
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(profile);
    // A timed-out turn may still be unwinding when the next test leases a workspace on this app.
    onTestFinished(() => {
      app.config.agents.profiles.pop();
      app.config.agents.ownSandbox = settings;
      app.baseUrl = baseUrl;
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    });
    const turn = async (trees: (typeof lead)[], resumeSessionId?: string) => {
      const r = await createRun(app, { userId: "owner", kind: "code", title: "多仓续聊", spaceId: a.id });
      const result = await runner.runRole(app, { role: "coder", profileId: profile.id, spaceId: a.id, signal,
        cwd: trees.length === 1 ? trees[0].slot : dirname(trees[0].path), runId: r.id, task: "核对当前目录", artifacts: true, persistSession: true, resumeSessionId,
        worktrees: trees.map(t => ({ ...t, branch: "fixture", base: "HEAD" })) });
      signal.throwIfAborted();
      return { sessionId: result.sessionId, inbox: join(app.home, "artifacts", "inbox", r.id), echo: JSON.parse(result.text) };
    };
    app.config.agents.ownSandbox = { mode: "require", writable: [], hidden: [] };
    const first = await turn([lead]);
    expect(first.echo.prompt.match(/在 omem 沙箱里。可写：/g)).toHaveLength(1);
    expect(first.echo.prompt).toContain(first.inbox);
    expect(first.sessionId).toBeTruthy();
    const second = await turn([helper, helperApi], first.sessionId);
    expect(second.echo).toMatchObject({ session: first.sessionId, resumed: true });
    expect(second.echo.prompt).not.toContain("# 角色：");
    expect(second.echo.prompt).not.toContain(first.inbox);
    expect(second.echo.prompt).not.toContain(lead.slot);
    for (const path of [helper.slot, helperApi.slot, second.inbox]) expect(second.echo.prompt).toContain(path);
    app.config.agents.ownSandbox.mode = "off";
    const third = await turn([helper, helperApi], second.sessionId);
    expect(third.echo.prompt).not.toContain("在 omem 沙箱里。可写：");
  });

  // Rewrites a checkout's .git pointer: Git for Windows hides that file, and a hidden file cannot be opened for writing there.
  it.skipIf(process.platform === "win32")("mounts the assigned slot and reads Git metadata from the registered repository", async () => {
    expect(await workspaceMounts(app, [lead])).toEqual({ ro: [realpathSync(join(a.root, ".git"))], rw: [realpathSync(lead.slot)], links: [] });
    // An unreadable checkout pointer must never cause discovery of another mount.
    const pointer = join(inline.path, ".git");
    const gitdir = realpathSync(join(b.root, ".git"));
    const original = readFileSync(pointer);
    writeFileSync(pointer, "gitdir: missing\n");
    try {
      expect(await workspaceMounts(app, [inline])).toEqual({ ro: [gitdir], rw: [realpathSync(inline.path)], links: [] });
    } finally {
      writeFileSync(pointer, original);
    }
  });

  it("recreates the multi-repo links and mounts only the selected trees writable", async () => {
    expect(await workspaceMounts(app, [lead, inline])).toEqual({
      ro: [join(a.root, ".git"), join(b.root, ".git")].map(p => realpathSync(p)),
      rw: [lead.slot, inline.path].map(p => realpathSync(p)),
      links: [{ path: join(realpathSync(group), a.id), target: realpathSync(lead.slot) }],
    });
  });

  it("mounts the pre-check's slots and inline checkouts read-only through their assigned links", async () => {
    const trees = [lead, inline];
    const plan = await workspaceMounts(app, trees, undefined, "read");
    expect(plan.rw).toEqual([]);
    expect(plan.ro).toEqual([join(a.root, ".git"), join(b.root, ".git"), lead.slot, inline.path].map(p => realpathSync(p)));
    expect(plan.links).toEqual([{ path: join(realpathSync(group), a.id), target: realpathSync(lead.slot) }]);
  });

  it.skipIf(!sandboxSupport().ok)("reads a leased checkout through the multi-repo pre-check cwd", async () => {
    const home = join(app.home, "pre-check-home");
    mkdirSync(home);
    const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec",
      'git -C web rev-parse HEAD && git -C api rev-parse HEAD && test ! -w web && test ! -w api && test ! -e "$1"', "sh", helper.slot],
      {}, group, { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, await workspaceMounts(app, [lead, inline], undefined, "read"));
    execFileSync(cmd.file, cmd.args, { env: cmd.env });
  });

  it("uses the helper's lease for the same repository", async () => {
    expect(await workspaceMounts(app, [helper])).toEqual({ ro: [realpathSync(join(a.root, ".git"))], rw: [realpathSync(helper.slot)], links: [] });
  });

  it("assigns a separate gitdir and read-only pointer to each member checkout", async () => {
    expect((await workspaceMounts(app, [{ ...lead, commits: false }], "legacy")).pointers).toBeUndefined();
    const plan = await workspaceMounts(app, [lead, inline], "multi");
    expect(plan.pointers?.map(p => p.path)).toEqual([join(realpathSync(lead.slot), ".git"), join(realpathSync(inline.path), ".git")]);
    for (const { source } of plan.pointers!) {
      const dir = readFileSync(source, "utf8").trim().slice(8);
      expect(plan.rw).toContain(dir);
      expect(plan.rw).not.toContain(dirname(dir));
    }
    expect(plan.rw).not.toContain(realpathSync(join(a.root, ".git")));
  });

  it.skipIf(!sandboxSupport().ok || process.platform !== "linux")("mounts a member gitdir through a linked data home, including a legacy pointer on resume", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "linked-member-git-")));
    const physical = join(root, "physical-home");
    const alias = join(root, "linked-home");
    mkdirSync(physical);
    symlinkSync(physical, alias, "dir");
    const linked = await testApp(join(alias, ".omem"));
    try {
      const repo = join(physical, "repo"), tree = join(physical, "work");
      mkdirSync(repo);
      const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      git(repo, "init", "-q");
      git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "base", "--allow-empty");
      git(repo, "worktree", "add", "-qb", "topic", tree);
      await createSpace(linked, { id: "fixture-repo", name: "fixture", kind: "repo", rootPath: repo });
      const actor = "linked-run", wt = { path: tree, space: "fixture-repo", branch: "topic", commits: true };
      const prepare = () => workspaceMounts(linked, [wt], actor);
      const oldDot = readFileSync(join(tree, ".git"));
      const base = git(tree, "rev-parse", "HEAD");
      const oldDir = join(linked.runsDir, actor, "member-git", wt.space, "git");
      let plan = await prepare();
      const dir = realpathSync(oldDir), pointer = plan.pointers![0].source;
      expect(plan.rw).toContain(dir);
      expect(plan.rw).not.toContain(oldDir);
      expect(pointer).toBe(realpathSync(pointer));
      expect(readFileSync(pointer, "utf8")).toBe("gitdir: " + dir + "\n");
      const home = join(physical, "member-home");
      mkdirSync(home);
      const run = (script: string, ...args: string[]) => {
        const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", script, "sh", ...args], {}, tree,
          { userId: "member", backend: "test", home, env: {}, hide: [physical], ro: [] }, plan);
        return execFileSync(cmd.file, cmd.args, { env: cmd.env, encoding: "utf8" }).trim();
      };
      expect(run('test ! -w .git && test ! -w "$1" && git cat-file -t HEAD && git rev-parse HEAD', join(repo, ".git", "config"))).toBe("commit\n" + base);
      const tip = run('echo draft > draft && git add draft && git commit -qm private && git rev-parse HEAD');
      const saved = ["HEAD", "index", "../state"].map(file => readFileSync(join(dir, file)));
      writeFileSync(pointer, "gitdir: " + oldDir + "\n");
      plan = await prepare();
      expect(readFileSync(pointer, "utf8")).toBe("gitdir: " + dir + "\n");
      expect(["HEAD", "index", "../state"].map(file => readFileSync(join(dir, file)))).toEqual(saved);
      expect(run("git cat-file -t HEAD && git rev-parse HEAD && git show HEAD:draft")).toBe("commit\n" + tip + "\ndraft");
      expect(readFileSync(join(tree, ".git"))).toEqual(oldDot);
      expect(git(tree, "rev-parse", "HEAD")).toBe(base);
    } finally { linked.db.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.skipIf(!sandboxSupport().ok)("keeps shared commits once and preserves attribution when either ref is unreadable", async () => {
    const repo = await repository("inspect-refs");
    const actor = "inspect-round";
    const wt = await leased(actor, repo);
    repo.git("-C", wt.slot, "switch", "-qc", "topic");
    const plan = await workspaceMounts(app, [{ ...wt, branch: "topic" }], actor);
    const dir = readFileSync(plan.pointers![0].source, "utf8").trim().slice(8);
    const git = (...args: string[]) => repo.git("--git-dir", dir, "--work-tree", wt.slot, ...args);
    git("commit", "--allow-empty", "-qm", "Omem-Task: T2");
    const inspect = () => inspectUnreceivedMemberGit(app, actor, repo.id);
    const expected = { messages: ["Omem-Task: T2\n"], worktree: "clean" };
    await expect(inspect()).resolves.toEqual({ ...expected, incomplete: false });
    git("branch", "other");
    git("symbolic-ref", "HEAD", "refs/heads/missing");
    await expect(inspect()).resolves.toEqual({ ...expected, incomplete: true });
    git("symbolic-ref", "HEAD", "refs/heads/other");
    git("branch", "-D", "topic");
    await expect(inspect()).resolves.toEqual({ ...expected, incomplete: true });
  });

  it.skipIf(!sandboxSupport().ok)("accepts only the assigned branch's fast-forward from the member sandbox", async () => {
    const repo = await repository("member-repo");
    const wt = await leased("member-round", repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: wt.slot, encoding: "utf8" }).trim();
    git("checkout", "-qb", "topic");
    const sibling = await leased("another-round", repo);
    const siblingAdmin = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: sibling.slot, encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    const actor = "member-round";
    const plan = await workspaceMounts(app, [{ ...wt, branch: "topic" }], actor);
    const home = join(app.home, "member-home");
    mkdirSync(home);
    const acct = { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] };
    const run = (script: string, ...args: string[]) => {
      const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", script, "sh", ...args], {}, wt.slot, acct, plan);
      return execFileSync(cmd.file, cmd.args, { env: cmd.env, encoding: "utf8" }).trim();
    };
    run('test -f "$1" && test ! -w "$1" && test -f "$2" && test ! -w "$2"', join(repo.root, ".git/config"), join(siblingAdmin, "HEAD"));
    const tip = run('echo hello > example && git add example && git commit -qm "direct commit" && git branch private-only && git rev-parse HEAD');
    expect(git("rev-parse", "HEAD")).toBe(base);
    const privateDir = readFileSync(plan.pointers![0].source, "utf8").trim().slice(8);
    writeFileSync(join(privateDir, "config"), "[invalid");
    const round = await createRun(app, { userId: "owner", kind: "code", spaceId: repo.id, title: "交付" });
    const task = await addTask(app, round.id, { title: "task fallback", kind: "build" }, "host");
    const accept = () => commitTask(app, actor, round.id, task.seq, [{ ...wt, branch: "topic", base }], () => []);
    writeFileSync(join(wt.slot, "staged"), "host edit");
    git("add", "staged");
    await expect(accept()).rejects.toThrow("宿主暂存区已变化");
    expect(git("show", ":staged")).toBe("host edit");
    expect(git("rev-parse", "HEAD")).toBe(base);
    git("restore", "--staged", "staged");
    rmSync(join(wt.slot, "staged"));
    const hook = join(repo.root, ".git/hooks/reference-transaction");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await accept();
    expect(git("rev-parse", "HEAD")).toBe(tip);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("branch", "--list", "private-only")).toBe("");
    await accept();
    writeFileSync(join(wt.slot, "second"), "second task");
    await accept();
    expect(git("log", "-1", "--format=%s")).toBe("task fallback");
    rmSync(hook);
    git("switch", "--detach");
    await expect(accept()).rejects.toThrow("分支或预期基点已变化");
    git("switch", "topic");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "concurrent");
    await expect(accept()).rejects.toThrow("预期基点已变化");
    expect(git("log", "-1", "--format=%s")).toBe("concurrent");
  });

  it.skipIf(!sandboxSupport().ok)("stages only the conflicted file edited in the member sandbox", async () => {
    const repo = await repository("resolve-text");
    const file = "决策 [1].md";
    const commit = (cwd: string, value: string) => {
      writeFileSync(join(cwd, file), value);
      execFileSync("git", ["--literal-pathspecs", "add", "--", file], { cwd });
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=test@example.org", "commit", "-qm", value], { cwd });
    };
    writeFileSync(join(repo.root, ".gitattributes"), "*.md conflict-marker-size=5\n");
    repo.git("add", ".gitattributes");
    commit(repo.root, "base");
    const wt = await leased("resolve-round", repo);
    commit(wt.slot, "ours");
    commit(repo.root, "theirs");
    const tip = repo.git("rev-parse", "HEAD").toString().trim();
    expect(() => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=test@example.org", "merge", tip], { cwd: wt.slot })).toThrow();
    const home = join(app.home, "resolve-home");
    mkdirSync(home);
    const left = await finishSync(wt.path, "合并", async files => {
      expect(files).toEqual([file]);
      const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", 'printf "combined\\n=======\\n" > "$1"; echo draft > draft', "sh", file],
        {}, wt.slot, { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, await workspaceMounts(app, [wt]));
      execFileSync(cmd.file, cmd.args, { env: cmd.env });
    });
    expect(left).toBeNull();
    expect(repo.git("-C", wt.slot, "show", "HEAD:" + file).toString()).toBe("combined\n=======\n");
    expect(repo.git("-C", wt.slot, "status", "--porcelain").toString().trim()).toBe("?? draft");
  });

  it.skipIf(!sandboxSupport().ok).each(["lead", "helper"])("finish_task receives a partial commit and the %s's remaining files", async (role) => {
    const repo = await repository("partial-" + role);
    const round = await createRun(app, { userId: "owner", kind: "code", spaceId: repo.id, title: "交付", input: { taskMode: true } });
    await dbRun(app.db, "update runs set status = 'running' where id = ?", round.id);
    const actor = role === "lead" ? round : await createRun(app, { userId: await runUser(app, round.id), kind: "agent", spaceId: repo.id, title: "助手", parentId: round.id, input: { helperOf: round.id } });
    const wt = await leased(actor.id, repo);
    const base = repo.git("rev-parse", "HEAD").toString().trim();
    await setRunOutput(app, actor.id, { worktrees: [{ ...wt, base }] });
    const task = await addTask(app, round.id, { title: "交付剩余文件", kind: "build" }, "host");
    await updateTask(app, round.id, task.seq, { state: "coding", coderRun: actor.id });
    const home = join(app.home, "home-" + role);
    mkdirSync(home);
    const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec",
      'echo first > initial && git add initial && git commit -qm "partial" -m "Omem-Task: T1" && git rev-parse HEAD && echo last > remaining'],
      {}, wt.slot, { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, await workspaceMounts(app, [wt], actor.id));
    const first = execFileSync(cmd.file, cmd.args, { env: cmd.env, encoding: "utf8" }).trim();
    const ctx = { userId: "owner", app, runId: actor.id, spaceId: repo.id, spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
    const result = await callTool(ctx, "finish_task", { task: task.seq, summary: "代码与测试已完成" });
    expect(result.isError, result.text).toBe(false);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: wt.path, encoding: "utf8" }).trim();
    expect(git("rev-parse", "HEAD^")).toBe(first);
    expect(git("show", "HEAD:remaining")).toBe("last");
    expect(git("log", "-1", "--format=%B")).toContain("Omem-Task: T" + task.seq);
    expect((await getTask(app, round.id, task.seq)).state).toBe(task.verifier ? "verify" : "done");
  });

  it.skipIf(!sandboxSupport().ok)("names the assigned member branch and rejects a private branch switch", async () => {
    const repo = await repository("named");
    const role = await saveRole(app, { name: "developer", scope: "global", permissions: ["code.delegate"] });
    await createUser(app, { id: "branch-member", name: "成员", role: role.id });
    await addMember(app, repo.id, "branch-member", "manager");
    const round = await createRun(app, { kind: "code", userId: "branch-member", spaceId: repo.id, title: "分支命名", input: { taskMode: true } });
    await dbRun(app.db, "update runs set status = 'running' where id = ?", round.id);
    const old = "omem/" + round.id;
    const wt = { ...await leased(round.id, repo), branch: old, newBranch: true, base: repo.git("rev-parse", "HEAD").toString().trim() };
    repo.git("-C", wt.path, "switch", "-qc", old);
    await setRunOutput(app, round.id, { worktrees: [wt] });
    const home = join(app.home, "branch-member-home");
    mkdirSync(home);
    const plan = await workspaceMounts(app, [wt], round.id);
    const run = (script: string) => {
      const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", script], {}, wt.slot,
        { userId: "branch-member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, plan);
      return execFileSync(cmd.file, cmd.args, { env: cmd.env, encoding: "utf8" }).trim();
    };
    const ctx = { app, userId: "branch-member", runId: round.id, spaceId: repo.id, spaces: [repo.id], tools: null, actor: "agent", role: "coder" } as ToolContext;
    const tip = run('echo change > first && git add first && git commit -qm "Omem-Task: T1" && git rev-parse HEAD');
    const name = (branch: string) => callTool(ctx, "name_work_branch", { space: repo.id, name: branch });
    repo.git("branch", "reserved");
    expect((await name("reserved")).isError).toBe(true);
    const named = await name("omem/example");
    expect(named.isError, named.text).toBe(false);
    expect(run("git branch --show-current")).toBe("omem/example");
    expect((await getRun(app, round.id)).output.worktrees).toMatchObject([{ branch: "omem/example", targetBranch: "omem/example" }]);
    const continued = { ...wt, branch: "omem/example" };
    expect(temporaryWorkBranch(continued, round.id)).toBe(false);
    expect(temporaryWorkBranch(wt, round.id, old)).toBe(false);
    expect(placeOnBranch(repo.root, continued)).toBe("你在分支 omem/example 上。");
    const task = await addTask(app, round.id, { title: "第一项", kind: "build" }, "host");
    await updateTask(app, round.id, task.seq, { state: "coding", coderRun: round.id });
    const finish = (seq: number) => callTool(ctx, "finish_task", { task: seq, summary: "交付" });
    expect((await finish(task.seq)).isError).toBe(false);
    expect(repo.git("rev-parse", "refs/heads/omem/example").toString().trim()).toBe(tip);
    expect((await getTask(app, round.id, task.seq)).state).toBe("done");
    const another = await addTask(app, round.id, { title: "第二项", kind: "build" }, "host");
    await updateTask(app, round.id, another.seq, { state: "coding", coderRun: round.id });
    run('git switch -qc other && git commit --allow-empty -qm other');
    expect((await finish(another.seq)).isError).toBe(true);
    expect(repo.git("rev-parse", "refs/heads/omem/example").toString().trim()).toBe(tip);
    expect((await getTask(app, round.id, another.seq)).state).toBe("coding");
  });

  it.skipIf(!sandboxSupport().ok).each(["refused", "crashed", "oversized-status", "commit-before-switch"])("merges accepted helper work and preserves a %s handoff", async failure => {
    const commitBeforeSwitch = failure === "commit-before-switch";
    const acceptedInB = failure === "refused" || failure === "crashed";
    const repos = [await repository(failure + "-a"), await repository(failure + "-b")];
    const round = await createRun(app, { userId: "owner", kind: "code", spaceId: repos[0].id, title: "多仓交付", input: { taskMode: true } });
    await dbRun(app.db, "update runs set status = 'running' where id = ?", round.id);
    const trees = await seqMap(repos, async repo => ({ ...await leased(round.id, repo), branch: "", base: repo.git("rev-parse", "HEAD").toString().trim() }));
    const tasks = await seqMap(repos, async repo => (await addTask(app, round.id, { title: repo.id, kind: "build" }, "host")).seq);
    for (const seq of tasks) await updateTask(app, round.id, seq, { state: "coding", coderRun: round.id });
    const home = join(app.home, "partial-helper-home-" + failure);
    mkdirSync(home);
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_, input) => {
      const actor = input.runId!;
      const worktrees = input.worktrees!;
      const plan = await workspaceMounts(app, worktrees, actor);
      const run = (script: string) => {
        const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", script], {}, input.cwd!,
          { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, plan);
        execFileSync(cmd.file, cmd.args, { env: cmd.env });
      };
      run(`cd ${repos[0].id} && echo first > first && git add first && git commit -qm "Omem-Task: T1"`);
      const ctx = { userId: "owner", app, runId: actor, spaceId: repos[0].id, spaces: null, tools: null, actor: "agent", role: "coder" } as ToolContext;
      const result = await callTool(ctx, "finish_task", { task: tasks[0], summary: "第一项完成" });
      expect(result.isError, result.text).toBe(false);
      run(`cd ${repos[0].id} && echo part > part && git add part && git commit -qm "Omem-Task: T2"`);
      if (acceptedInB) run(`cd ${repos[1].id} && echo received > accepted && git add accepted && git commit -qm "Omem-Task: T2"`);
      const second = await callTool(ctx, "finish_task", { task: tasks[1], summary: "两仓的改动均已完成" });
      expect(second.isError, second.text).toBe(false);
      expect((await getTask(app, round.id, tasks[1])).state).toBe("done");
      const patch = 'echo other > other && git add other && git commit -qm "Omem-Task: T2"';
      if (commitBeforeSwitch) run(`cd ${repos[1].id} && ${patch} && git switch -qc private HEAD^`);
      else run(`cd ${repos[1].id} && git switch -qc private && ${patch}`);
      run(`cd ${repos[1].id} && echo draft > draft`);
      if (failure === "oversized-status") {
        // More than 128 KiB of porcelain output at the worktree root.
        run(`cd ${repos[1].id}; i=0; while [ "$i" -lt 800 ]; do : > "${"f".repeat(180)}$i"; i=$((i+1)); done`);
      }
      if (failure === "crashed") throw new Error("助手异常退出");
      return { text: "完成" } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    try {
      await registerRound(app, round.id, { worktrees: trees, repos: await seqMap(repos, repo => getSpace(app, repo.id)), spaces: repos.map(repo => repo.id),
        signal: new AbortController().signal, event: () => {}, where: dir => dir });
      await dispatchTasks(app, round.id, [{ tasks }]);
      writeFileSync(join(trees[0].path, "first"), "lead");
      repos[0].git("-C", trees[0].path, "add", "first");
      repos[0].git("-C", trees[0].path, "-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-qm", "lead");
      const ids = await joinHelpers(app, round.id, async (wt, files) => {
        expect(files).toEqual(["first"]);
        const cmd = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-ec", 'printf "first\\n=======\\n" > first'],
          {}, wt.path, { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] }, await workspaceMounts(app, [wt]));
        execFileSync(cmd.file, cmd.args, { env: cmd.env });
      });
      const run = await getRun(app, ids[0]);
      expect(run.error).toContain(failure === "crashed" ? "助手异常退出" : repos[1].id);
      expect(run.output.commits).toMatchObject({ [repos[0].id]: [expect.any(String), expect.any(String)], [repos[1].id]: acceptedInB ? [expect.any(String)] : [] });
      expect(repos[0].git("-C", trees[0].path, "show", "HEAD:first").toString()).toBe("first\n=======\n");
      expect(repos[0].git("-C", trees[0].path, "show", "HEAD:part").toString()).toBe("part\n");
      if (acceptedInB) expect(repos[1].git("-C", trees[1].path, "show", "HEAD:accepted").toString()).toBe("received\n");
      expect(run.output.refusals).toMatchObject([{ space: repos[1].id, tasks: [tasks[1]], unknown: true }]);
      const failed = (run.output.worktrees as typeof trees)[1];
      expect(readFileSync(join(failed.path, "draft"), "utf8")).toBe("draft\n");
      const privateDir = join(app.runsDir, run.id, "member-git", failed.space, "git");
      const patchRef = commitBeforeSwitch ? "refs/heads/work" : "HEAD";
      expect(repos[1].git("--git-dir", privateDir, "show", patchRef + ":other").toString()).toBe("other\n");
      expect((await settleCodingRound(app, round.id, round.id, trees, 1, ids)).finished).toEqual([tasks[0]]);
      expect((await getTask(app, round.id, tasks[0])).state).toBe("done");
      const partial = await getTask(app, round.id, tasks[1]);
      expect(partial.state).toBe("todo");
      expect(partial.notes.at(-1)?.text).toContain(repos[1].id + "：" + (failure === "crashed" ? "助手异常退出" : "成员工作区已切换分支"));
    } finally { fake.mockRestore(); }
  });

  it.skipIf(!sandboxSupport().ok)("opens both repositories in bubblewrap and keeps the helper's slot hidden", async () => {
    const home = join(app.home, "account");
    mkdirSync(home);
    writeFileSync(join(group, "unassigned"), "host only");
    const probe = [
      'git -C web rev-parse --verify HEAD',
      'git -C api rev-parse --verify HEAD',
      'touch web/new-file api/new-file',
      'git -C web add new-file && git -C web commit -qm web-change',
      'git -C api add new-file && git -C api commit -qm api-change',
      'test ! -e unassigned && test ! -w "$1" && test ! -e "$2"',
    ].join(" && ");
    const acct = { userId: "member", backend: "test", home, env: {}, hide: [app.home], ro: [] };
    const command = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-c", probe, "sh", join(a.root, ".git"), helper.slot], {}, group,
      acct, await workspaceMounts(app, [lead, inline], "multi"));
    execFileSync(command.file, command.args, { env: command.env });
    for (const wt of [lead, inline]) {
      expect(await receiveMemberGit(app, "multi", wt.space, wt.path, "finish")).toBe(true);
      expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: wt.path, encoding: "utf8" }).trim()).toBe(wt.space + "-change");
    }
    for (const repo of [a, b]) expect(repo.git("log", "-1", "--format=%s").toString().trim()).toBe("init");

    const child = sandboxCommand({ file: "/bin/sh", prefix: [] },
      ["-c", 'git -C web rev-parse --verify HEAD && git -C api rev-parse --verify HEAD && touch web/helper-file && test ! -e "$1" && test ! -e "$2"', "sh", lead.slot, inline.path],
      {}, dirname(helper.path), acct, await workspaceMounts(app, [helper, helperApi]));
    execFileSync(child.file, child.args, { env: child.env });
  });
});

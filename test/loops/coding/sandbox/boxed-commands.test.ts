import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run as sql } from "../../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { hideLinkedFolders } from "../../../../src/kernel/agent/run/own-run.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { runEvents, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { ownMounts, ownSandboxEnv } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { accountOf, bwrapArgs, egressRequested, publicEnv, sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { hostAccount } from "../../../../src/kernel/identity/space-jobs.ts";
import type { WorktreeRef } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { leaseWorkspace } from "../../../../src/loops/coding/branch/workspaces.ts";
import { prepareTree, repositoryCommand } from "../../../../src/loops/coding/code.ts";
import { checkoutBranch } from "../../../../src/loops/coding/run/worktrees.ts";
import { peerWorkspace } from "../../../../src/loops/coding/peer-code.ts";
import { createCodeRound } from "../../../../src/loops/supervise/supervisor-code.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();

describe("计划和环境（不启动沙箱）", () => {
  it("关联到空间的目录整个藏起来，只把这次的工作区和仓库的 Git 对象挂回", () => {
    const home = "/home/me", web = `${home}/projects/web`, slot = `${home}/.omem/workspaces/web/1`;
    const box = { data: `${home}/.omem`, home, state: [], writable: [], hidden: [], runtime: [`${home}/.omem/bin`, `${web}/tools/omem`, "/usr/lib/node"], secretEnv: [], readOnly: false,
      linkedFolders: [web, `${home}/projects/api`] };
    const workspace = { ro: [`${web}/.git/objects`], rw: [slot], ignored: [`${slot}/node_modules`] };
    const plan = ownMounts(box, slot, workspace);
    expect(plan.hide).toEqual([box.data, web, `${home}/projects/api`, "/tmp"]);
    expect(plan.rw).toEqual([slot]);
    // What the run itself is started from is mounted back even where it lies in such a folder.
    expect(plan.ro).toEqual([`${web}/.git/objects`, `${home}/.omem/bin`, `${web}/tools/omem`]);
    const line = bwrapArgs({ ...plan, minimalRoot: true, cwd: slot, command: "/bin/true", args: [] }).args.join(" ");
    for (const [hidden, back] of [[`--tmpfs ${web} `, `--ro-bind-try ${web}/.git/objects`], [`--tmpfs ${box.data} `, `--bind ${slot} ${slot}`]]) {
      expect(line).toContain(hidden);
      expect(line.indexOf(hidden)).toBeLessThan(line.indexOf(back));
    }
    // Only a delegation that stays in the sandbox: the owner's own box is what it was.
    expect(ownMounts({ ...box, linkedFolders: undefined }, slot, workspace)).not.toHaveProperty("ignored");
    expect(ownMounts({ ...box, linkedFolders: undefined }, slot, workspace).hide).toEqual([box.data, "/tmp"]);
    expect(ownMounts({ ...box, readOnly: true }, slot, { ro: [slot], rw: [], ignored: [`${slot}/node_modules`] }).ignored).toEqual([`${slot}/node_modules`]);
  });

  it("命令的环境不带密钥和服务自己的变量，网络和成员沙箱一致", async () => {
    const service = { PATH: "/usr/bin", LANG: "C", OMEM_HOME: "/x", OMEM_DATABASE: "/x/omem.db", ACME_API_TOKEN: "t", OPENAI_API_KEY: "k", DB_PASSWORD: "p", SSH_AUTH_SOCK: "/s", GIT_CONFIG_COUNT: "1", DEPLOY_PRIVATE_KEY: "d" };
    expect(publicEnv(service)).toEqual({ PATH: "/usr/bin", LANG: "C" });
    expect(ownSandboxEnv(publicEnv(service), { OMEM_BASE: "abc", OMEM_ARTIFACTS: "/a" }, [])).toEqual({ PATH: "/usr/bin", LANG: "C", OMEM_BASE: "abc", OMEM_ARTIFACTS: "/a", TMPDIR: "/tmp" });
    const app = await testApp();
    const mode = (egress: "strict-only" | "all-sandboxed" | "off", accountIsolation: "prefer" | "require") => {
      app.config.security.egress.mode = egress;
      app.config.agents.accountIsolation = accountIsolation;
      return [egressRequested(app.config, { memberCommand: true }, true), egressRequested(app.config, { ownAccount: { userId: "wang" } }), egressRequested(app.config, {}, true)];
    };
    expect(mode("strict-only", "prefer")).toEqual([false, false, false]);
    expect(mode("strict-only", "require")).toEqual([true, true, false]);
    expect(mode("all-sandboxed", "prefer")).toEqual([true, true, true]);
    expect(mode("off", "require")).toEqual([false, false, false]);
    app.db.close();
  });
});

/** HOME, with the data directory, the repository and another one in it, as on a person's machine. Not below /tmp, which every sandbox replaces. */
describe.skipIf(!support.ok)("真沙箱里跑 " + (support.reason ?? ""), () => {
  const SECRET = "FIXTURE-PRIVATE-TEXT";
  let base: string, home: string, web: string, api: string;
  let app: Awaited<ReturnType<typeof testApp>>, server: FastifyInstance, run: Run, wt: WorktreeRef;
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const check = (command: string, timeoutMs?: number) => repositoryCommand(app, run, wt, command, new AbortController().signal, timeoutMs);

  beforeEach(async () => {
    base = realpathSync(mkdtempSync("/var/tmp/omem-boxed-"));
    home = join(base, "home");
    const write = (path: string, text = SECRET) => { mkdirSync(join(home, path, ".."), { recursive: true }); writeFileSync(join(home, path), text); };
    for (const path of [".ssh/config", ".codex/auth.json", ".claude/.credentials.json", ".config/gh/hosts.yml", ".git-credentials"]) write(path);
    write(".npmrc", `registry=https://registry.example.com/\n//registry.example.com/:_authToken=${SECRET}\n`);
    write(".cache/pkg/known", "known");
    vi.stubEnv("HOME", home);
    vi.stubEnv("ACME_API_TOKEN", SECRET);
    vi.stubEnv("OMEM_FIXTURE", SECRET);
    vi.stubEnv("DB_PASSWORD", SECRET);
    [web, api] = ["web", "api"].map(name => {
      const root = join(home, "projects", name);
      mkdirSync(root, { recursive: true });
      git(root, "init", "-q", "-b", "main");
      writeFileSync(join(root, "a.txt"), "a\n");
      writeFileSync(join(root, ".gitignore"), "node_modules\n.env\n");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "init");
      git(root, "remote", "add", "origin", `https://me:${SECRET}@git.example.com/${name}.git`);
      writeFileSync(join(root, ".env"), SECRET);
      return root;
    });
    mkdirSync(join(home, ".omem"));
    app = await testApp(join(home, ".omem"));
    writeFileSync(join(app.home, "note.txt"), SECRET);
    await createSpace(app, { id: "jia", name: "项目甲", kind: "project" });
    await createSpace(app, { id: "web", name: "前端", kind: "repo", rootPath: web, parentId: "jia" });
    await createSpace(app, { id: "api", name: "接口", kind: "repo", rootPath: api });
    await createUser(app, { id: "wang", name: "小王" });
    await addMember(app, "jia", "wang", "editor");
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    run = await createCodeRound(app, { kind: "code", userId: "wang", spaceId: "jia", title: "交办", input: { task: "改", repos: ["web"] } });
    await sql(app.db, "update runs set status = 'running' where id = ?", run.id);
    const path = join(app.runsDir, run.id, "work", "web");
    const slot = (await leaseWorkspace(app, await getSpace(app, "web"), run.id, path, () => {}))!.path;
    git(slot, "checkout", "-q", "-b", "topic");
    const start = git(slot, "rev-parse", "HEAD");
    wt = { space: "web", path, slot, branch: "topic", base: start, start, commits: true };
  }, 120_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await server?.close();
    app?.db.close();
    // A run's private folders can be left read-only; the runner's machine is thrown away.
    try { rmSync(base, { recursive: true, force: true }); } catch { /* see above */ }
  });

  it("检查命令读不到数据目录、登录、别的仓库和服务的环境，仍读得到工具链和自己的工作区", async () => {
    const seen = await check(`for f in "${app.home}/omem.db" "${app.home}/note.txt" ~/.ssh/config ~/.codex/auth.json ~/.claude/.credentials.json ~/.config/gh/hosts.yml ~/.git-credentials ~/.npmrc "${web}/.env" "${web}/.git/config" "${api}/a.txt" "${api}/.env"; do cat "$f"; done
      ls -A "${api}"; echo "$(env | grep -c -e ${SECRET} -e OMEM_FIXTURE) 个不该有的变量"; cat ~/.cache/pkg/known; node --version && echo "base $OMEM_BASE"`);
    expect(seen.code, seen.output).toBe(0);
    expect(seen.output).not.toContain(SECRET);
    expect(seen.output).not.toContain("SQLite format");
    expect(seen.output).toContain("\n0 个不该有的变量");
    expect(seen.output).toContain("registry=https://registry.example.com/");
    expect(seen.output).toMatch(/known\s*v\d+/);
    expect(seen.output).toContain(`base ${wt.base}`);
    expect((await runEvents(app, run.id)).find(e => (e.data as { operation?: string }).operation === "check")?.data).toMatchObject({ executor: "sandbox", userId: "wang" });
  }, 120_000);

  it("写工作区里的文件、提交都行，提交接到工作分支上；写别处不落到宿主机", async () => {
    const made = await check(`echo b > b.txt && git add b.txt && git commit -q -m "检查里的提交" && echo left > c.txt && mkdir -p ~/.cache/pkg; echo new > ~/.cache/pkg/new; echo x > ~/planted; git status --porcelain`);
    expect(made.code, made.output).toBe(0);
    expect(made.output).not.toContain("没有接到工作分支上");
    expect(git(wt.slot!, "log", "-1", "--format=%s", "topic")).toBe("检查里的提交");
    expect(made.commit).toBe(git(wt.slot!, "rev-parse", "HEAD"));
    // Left uncommitted by a check: still there, for the round to settle as it always did.
    expect(git(wt.slot!, "status", "--porcelain")).toBe("?? c.txt");
    expect(existsSync(join(home, ".cache/pkg/new"))).toBe(false);
    expect(existsSync(join(home, "planted"))).toBe(false);
    expect(existsSync(join(app.runsDir, run.id, "commands")) ? execFileSync("ls", [join(app.runsDir, run.id, "commands")], { encoding: "utf8" }) : "").toBe("");
    const setup = await prepareTree(app, run, wt, "mkdir -p node_modules && echo dep > node_modules/dep", new AbortController().signal);
    expect(setup.code, setup.output).toBe(0);
    expect(readFileSync(join(wt.slot!, "node_modules/dep"), "utf8")).toBe("dep\n");

    // The owner uses the same repository command path, without making the delegation a member's.
    const { userId } = await hostAccount(app);
    const own = await createCodeRound(app, { kind: "code", userId, spaceId: "jia", title: "本人交办", input: { task: "改", repos: ["web"], peerCoder: { caller: "laptop" } } });
    expect(own.input.executor).toBe("host");
    await sql(app.db, "update runs set status = 'running' where id = ?", own.id);
    app.config.agents.ownSandbox.mode = "require";
    const path = join(app.runsDir, own.id, "work", "web");
    const slot = (await leaseWorkspace(app, await getSpace(app, "web"), own.id, path, () => {}))!.path;
    git(slot, "checkout", "-q", "-b", "owner-topic");
    const tree = { ...wt, slot, path, branch: "owner-topic" };
    const install = await prepareTree(app, own, tree, 'test -z "$DB_PASSWORD" && test ! -s ~/.codex/auth.json && echo ready > installed && echo private > ~/owner-setup', new AbortController().signal);
    expect(install.code, install.output).toBe(0);
    const verified = await repositoryCommand(app, own, tree, `test -z "$ACME_API_TOKEN" && test ! -s "${app.home}/omem.db" && test ! -s "${api}/.env" && test ! -s ~/.ssh/config && grep ready installed && git add installed && git commit -q -m "仓库检查" && echo private > ~/owner-check`, new AbortController().signal);
    expect(verified.code, verified.output).toBe(0);
    expect(git(slot, "log", "-1", "--format=%s", tree.branch)).toBe("仓库检查");
    for (const file of ["owner-setup", "owner-check"]) expect(existsSync(join(home, file))).toBe(false);
    expect((await runEvents(app, own.id)).map(e => e.data)).toEqual(expect.arrayContaining(["setup", "check"].map(operation =>
      expect.objectContaining({ operation, executor: "sandbox", userId }))));

    // Pause a successful sandbox command after it commits. A host edit must survive
    // the failed handoff, and the commit must still be readable after cleanup.
    const script = 'echo saved > saved.txt && git add saved.txt && git commit -qm saved && git rev-parse HEAD > ready && while ! test -f release; do sleep .05; done';
    const interrupt = async (round: string, dir: string, job: Promise<string>, change: () => void) => {
      let tip: string;
      try {
        tip = await vi.waitFor(() => {
          const id = readFileSync(join(dir, "ready"), "utf8").trim();
          expect(id).toMatch(/^[a-f0-9]{40,64}$/);
          return id;
        }, { timeout: 15_000 });
        change();
      } finally { writeFileSync(join(dir, "release"), ""); }
      const result = await job;
      expect(result).toContain(tip);
      expect(result).not.toContain(SECRET);
      expect(result).not.toContain(app.home);
      expect(readdirSync(join(app.runsDir, round, "commands"))).toEqual([]);
      expect(git(dir, "show", tip + ":saved.txt")).toBe("saved");
      expect(git(dir, "for-each-ref", "--contains", tip)).toBe("");
      expect((await runEvents(app, round)).map(e => e.data)).toContainEqual(expect.objectContaining({ recoveryCommit: tip }));
      return result;
    };
    const result = await interrupt(run.id, wt.slot!, check(script).then(c => `${c.code} ${c.output}`),
      () => { git(wt.slot!, "commit", "-q", "--allow-empty", "-m", "concurrent"); });
    expect(result).toMatch(/^1 .*宿主工作树分支或预期基点已变化/s);
    expect(git(wt.slot!, "log", "-1", "--format=%s")).toBe("concurrent");

    await setRunOutput(app, own.id, { worktrees: [tree] });
    await sql(app.db, "update runs set status = 'done' where id = ?", own.id);
    await updateSpace(app, "web", { settings: { peerCommands: "save: " + script } });
    const peer = await interrupt(own.id, slot, peerWorkspace(app, own.id, "laptop", { action: "run", command: "save" }), () => {
      writeFileSync(join(slot, "host.txt"), "staged");
      git(slot, "add", "host.txt");
    });
    expect(peer).toMatch(/退出码 1.*宿主暂存区已变化/s);
    expect(git(slot, "show", ":host.txt")).toBe("staged");
    expect(git(slot, "rev-parse", "HEAD")).toBe(verified.commit);
  }, 120_000);

  it("换不掉宿主的 Git 要看的 .git，评审已有分支时也一样", async () => {
    const pointer = readFileSync(join(wt.slot!, ".git"), "utf8");
    for (const tree of [wt, { ...wt, commits: false }]) {
      const tried = await repositoryCommand(app, run, tree, `mkdir evil; rm -f .git; mv evil .git; echo "gitdir: $PWD/evil" > .git; git remote -v; git status --short >/dev/null && echo works; git config --local demo.note value && echo writable`, new AbortController().signal);
      expect(tried.output).toContain("works");
      expect(tried.output).not.toContain(SECRET);
      expect(tried.output.includes("writable")).toBe(tree.commits);
      expect(readFileSync(join(wt.slot!, ".git"), "utf8")).toBe(pointer);
    }

    // Branch reviews keep HEAD at the merge base and the reviewed commit staged.
    writeFileSync(join(wt.path, "a.txt"), "changed\n");
    writeFileSync(join(wt.path, "added.txt"), "added\n");
    git(wt.slot!, "add", "a.txt", "added.txt");
    git(wt.slot!, "commit", "-qm", "待评审的改动");
    const { userId } = await hostAccount(app);
    app.config.agents.ownSandbox.mode = "require";
    const review = await createCodeRound(app, { kind: "code", userId, spaceId: "jia", title: "评审", input: { task: "评审", repos: ["web"] } });
    await sql(app.db, "update runs set status = 'running' where id = ?", review.id);
    const path = join(app.runsDir, review.id, "work", "web");
    const tree = await checkoutBranch(app, await getSpace(app, "web"), review.id, { branch: "topic", base: "main" }, path, false, () => {});
    const staged = git(tree.path, "diff", "--cached", "--name-status");
    expect(staged).toBe("M\ta.txt\nA\tadded.txt");
    const seen = await repositoryCommand(app, review, tree, 'git rev-parse HEAD && git diff --cached --name-status && git diff --quiet && git remote -v', new AbortController().signal);
    expect(seen.code, seen.output).toBe(0);
    expect(seen.output.trim()).toBe(tree.base + "\n" + staged);
    expect(git(tree.path, "diff", "--cached", "--name-status")).toBe(staged);
  }, 120_000);

  it("超时和取消时整个进程树一起停", async () => {
    // Limit ps to sleep and this worker (at least one row even after all sleepers exit).
    const sleep = `sleep 3017.${process.pid}`, detached = `sleep 3018.${process.pid}`;
    const running = () => execFileSync("ps", ["-C", "sleep", "-p", String(process.pid), "-o", "args="], { encoding: "utf8" })
      .split("\n").filter(line => line === sleep || line === detached);
    const slow = await check(`${sleep} & setsid ${detached} & wait`, 3000);
    expect(slow.code).toBe(-1);
    expect(slow.output).toContain("命令超时");
    expect(running()).toEqual([]);
    const cancelled = await repositoryCommand(app, run, wt, `${sleep} & wait`, AbortSignal.timeout(3000));
    expect(cancelled.code).not.toBe(0);
    expect(running()).toEqual([]);
  }, 120_000);

  it("编码 Agent 在本人沙箱关着时也进沙箱，看不到别的仓库；用成员自己的账号时同样藏起来", async () => {
    expect(app.config.agents.ownSandbox.mode).toBe("off");
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "web", runId: run.id, userId: "wang", profile, cwd: wt.slot, worktrees: [wt], worktreeAccess: "commit" });
    try {
      const box = prep.isolation.box!;
      expect(box).toBeDefined();
      if (box.dataView && "load" in box.dataView) box.dataView = await box.dataView.load();
      const child = launch("/bin/sh", ["-c", `cat "${api}/a.txt" "${api}/.env" "${web}/.env" ~/.ssh/config "${app.home}/omem.db"; echo ok > from-agent && git add from-agent && git commit -q -m "Agent 的提交" && echo committed`],
        { cwd: wt.slot!, ownSandbox: box, env: prep.mcp.env });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => output += chunk);
      await once(child, "close");
      expect(output).toContain("committed");
      expect(output).not.toContain(SECRET);
      expect(output).not.toMatch(/^a$/m);
    } finally { await revokeToolToken(prep.token); }
    const account = { userId: "wang", backend: "fixture", home: join(app.home, "accounts/wang/home"), env: {}, hide: [app.home], ro: [] };
    expect(accountOf(await hideLinkedFolders(app, run.id, { ...profile, ownAccount: account } as typeof profile))!.hide.toSorted()).toEqual([app.home, api, web]);
    expect(accountOf(await hideLinkedFolders(app, null, { ...profile, ownAccount: account } as typeof profile))!.hide).toEqual([app.home]);
  }, 120_000);
});

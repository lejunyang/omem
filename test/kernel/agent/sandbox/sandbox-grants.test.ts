import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { canGrantPath, addGrant, applyGrants, grantsFor, listGrants, offerSandboxGrant, revokeGrant } from "../../../../src/kernel/agent/sandbox/sandbox-grants.ts";
import { ownMounts } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { grantAt, pathAccess, sandboxView } from "../../../../src/kernel/agent/sandbox/sandbox-access.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { ensureAccountHome, localAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { hostAccount } from "../../../../src/kernel/identity/space-jobs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { createApiToken, createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const posixIt = it.runIf(process.platform !== "win32");
let app: Awaited<ReturnType<typeof testApp>>, home: string, outside: string, server: Awaited<ReturnType<typeof startServer>>;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "omem-grant-home-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  app = await testApp();
  // Outside HOME and /tmp: a writable grant under /tmp would be refused by the same rules as settings.
  outside = realpathSync(mkdtempSync(join(process.cwd(), ".grant-test-out-")));
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  setSandboxSupportForTests(undefined);
  await server.close();
  try { app?.db.close(); } catch { /* never opened */ }
  if (app) rmSync(app.home, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("canGrantPath：哪些路径能授权", () => {
  posixIt("登录路径本身、它的上级和下级都不行", async () => {
    mkdirSync(join(home, ".ssh"), { recursive: true });
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    for (const raw of ["~/.ssh", "~/.ssh/id_rsa", "~/.ssh/keys", "~/.config", "~/.config/gh"]) {
      const d = await canGrantPath(app, { rawPath: raw, access: "ro", home });
      expect(d.ok, raw).toBe(false);
      if (!d.ok) expect(d.reason).toContain("登录或凭据");
    }
  });

  posixIt("符号链接指进登录目录时按指向判断", async () => {
    mkdirSync(join(home, ".ssh"), { recursive: true });
    symlinkSync(join(home, ".ssh"), join(home, "ln-to-ssh"));
    const d = await canGrantPath(app, { rawPath: join(home, "ln-to-ssh"), access: "ro", home });
    expect(d.ok).toBe(false);
  });

  posixIt("omem 数据目录和成员账号目录不行，根和 HOME 根不行", async () => {
    mkdirSync(join(app.home, "accounts", "ann", "home"), { recursive: true });
    for (const raw of [app.home, join(app.home, "accounts", "ann"), join(app.home, "accounts", "ann", "home", "x"), "/", home])
      expect((await canGrantPath(app, { rawPath: raw, access: "ro", home })).ok, raw).toBe(false);
    for (const raw of ["/proc/1", "/sys/kernel", "/dev/null"])
      expect((await canGrantPath(app, { rawPath: raw, access: "ro", home })).ok, raw).toBe(false);
    if (process.platform === "linux") {
      const store = "/var/tmp/omem-home-" + process.getuid!();
      for (const access of ["ro", "rw"] as const)
        for (const rawPath of [store, join(store, "identity", "run", "workspace-upper")])
          expect(await canGrantPath(app, { rawPath, access, home })).toMatchObject({ ok: false, reason: expect.stringContaining("身份层") });
    }
  });

  posixIt("可写授权另外排除系统目录；普通目录可以", async () => {
    const share = join(outside, "shared");
    mkdirSync(share);
    expect(await canGrantPath(app, { rawPath: share, access: "rw", home })).toMatchObject({ ok: true, path: share });
    expect((await canGrantPath(app, { rawPath: "/etc", access: "rw", home })).ok).toBe(false);
    expect((await canGrantPath(app, { rawPath: "/tmp", access: "rw", home })).ok).toBe(false);
    // Read-only on a system folder is still refused by the system-folder rule.
    expect((await canGrantPath(app, { rawPath: "/proc", access: "ro", home })).ok).toBe(false);
  });

  posixIt("本人隐藏设置里的目录不能授权", async () => {
    const secret = join(home, "secret-room");
    mkdirSync(secret);
    app.config.agents.ownSandbox.hidden.push(secret);
    expect((await canGrantPath(app, { rawPath: secret, access: "ro", home })).ok).toBe(false);
    expect((await canGrantPath(app, { rawPath: join(secret, "child"), access: "ro", home })).ok).toBe(false);
  });
});

describe("授权的存取", () => {
  posixIt("只有本人能改；写审计；同范围同路径升级而不是重复", async () => {
    await createUser(app, { id: "ann", name: "成员 A" });
    const dir = join(outside, "docs");
    mkdirSync(dir);
    await expect(() => addGrant(app, "ann", { scopeKind: "user", scopeId: "ann", path: dir, access: "ro", home })).rejects.toThrow(/只有本人/);
    const first = await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: dir, access: "ro", home });
    expect(await grantsFor(app, { userId: "ann" })).toHaveLength(1);
    expect(await grantsFor(app, { userId: "owner" })).toHaveLength(0);
    const again = await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: dir, access: "rw", home });
    expect(again.id).toBe(first.id);
    expect(again.access).toBe("rw");
    expect(await all(app.db, "select * from audit_events where action = 'sandbox.grant'")).toHaveLength(2);
    const revoked = await revokeGrant(app, OWNER, first.id);
    expect(revoked.revokedAt).toBeTruthy();
    expect(await one(app.db, "select 1 from audit_events where action = 'sandbox.grant.revoke'")).toBeTruthy();
    expect(await grantsFor(app, { userId: "ann" })).toHaveLength(0);
    const listed = await listGrants(app);
    expect(listed).toHaveLength(1);
    expect(listed[0].revokedAt).toBeTruthy();
    await expect(() => revokeGrant(app, "ann", first.id)).rejects.toThrow(/只有本人/);
  });

  posixIt("空间和 all 范围按运行的用户和空间命中", async () => {
    const dir = join(outside, "team");
    mkdirSync(dir);
    await addGrant(app, OWNER, { scopeKind: "space", scopeId: "space-a", path: dir, access: "ro", home });
    await addGrant(app, OWNER, { scopeKind: "all", path: join(outside, "everybody"), access: "ro", home });
    expect((await grantsFor(app, { userId: "ann", spaceId: "space-a" })).map(g => g.scopeKind).sort()).toEqual(["all", "space"]);
    expect((await grantsFor(app, { userId: "ann", spaceId: "space-b" })).map(g => g.scopeKind)).toEqual(["all"]);
  });
});

describe("applyGrants：进挂载计划前再过一遍", () => {
  posixIt("只读和可写分开；同路径可写覆盖只读；不存在的跳过且不计 hits", async () => {
    const ro = join(outside, "ro"), rw = join(outside, "rw"), gone = join(outside, "gone");
    mkdirSync(ro); mkdirSync(rw);
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: ro, access: "ro", home });
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: rw, access: "rw", home });
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: gone, access: "ro", home });
    const got = await applyGrants(app, { userId: "ann", runId: "run-1", home });
    expect(got.ro).toEqual([ro]);
    expect(got.rw).toEqual([rw]);
    expect(got.missing).toEqual([gone]);
    expect((await one<{ hits: number }>(app.db, "select hits from sandbox_grants where path = ?", gone))?.hits).toBe(0);
    // One hit per run per grant, even when applied twice; a new run counts again.
    await applyGrants(app, { userId: "ann", runId: "run-1", home });
    await applyGrants(app, { userId: "ann", runId: "run-2", home });
    expect((await one<{ hits: number }>(app.db, "select hits from sandbox_grants where path = ?", ro))?.hits).toBe(2);
  });

  posixIt("授权之后目录又被声明成登录路径时，登录优先、本轮跳过", async () => {
    const dir = join(outside, "later-login");
    mkdirSync(dir, { recursive: true });
    const grant = await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: dir, access: "ro", home });
    app.config.agents.ownSandbox.loginPaths = [dir];
    const got = await applyGrants(app, { userId: "ann", runId: "run-9", home });
    expect(got.ro).toEqual([]);
    expect(got.skipped[0]).toMatchObject({ path: dir });
    expect(got.grants).toHaveLength(0);
    // The grant itself stays on record and can be revoked.
    expect((await revokeGrant(app, OWNER, grant.id)).revokedAt).toBeTruthy();
  });

  posixIt("撤销后下一轮不再挂载", async () => {
    const dir = join(outside, "revokable");
    mkdirSync(dir);
    const grant = await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: dir, access: "rw", home });
    expect((await applyGrants(app, { userId: "ann", runId: "r1", home })).rw).toEqual([dir]);
    await revokeGrant(app, OWNER, grant.id);
    expect((await applyGrants(app, { userId: "ann", runId: "r2", home })).rw).toEqual([]);
  });
});

describe("挂载计划和沙箱视图", () => {
  posixIt("本人沙箱：授权目录进 ownMounts，隐藏的照旧被滤掉", async () => {
    const granted = join(outside, "own-grant");
    mkdirSync(granted);
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: OWNER, path: granted, access: "rw", home });
    const box = { data: realpathSync(app.home), home, state: [], writable: [], hidden: [], runtime: [], secretEnv: [], readOnly: false,
      grantRo: [], grantRw: [granted], grants: [{ id: "g1", path: granted, access: "rw" as const }] };
    const plan = ownMounts(box, join(home, "work"), undefined);
    expect(plan.rw).toContain(granted);
    const view = sandboxView({ profile: { env: {} }, workspace: { ro: [], rw: [] }, own: { ...box, plan } } as never)!;
    expect(pathAccess(view, join(granted, "a.txt")).access).toBe("rw");
    expect(grantAt(view, join(granted, "a.txt"))).toMatchObject({ path: granted, access: "rw" });
    if (process.platform === "linux") {
      const store = "/var/tmp/omem-home-" + process.getuid!();
      const parent = { ...view, rw: ["/var/tmp"], grants: [{ path: "/var/tmp", access: "rw" as const }] };
      for (const path of ["/var/tmp", store + "-example"]) {
        expect(pathAccess(parent, path)).toEqual({ access: "rw", by: "/var/tmp" });
        expect(grantAt(parent, path)).toEqual(parent.grants[0]);
      }
      for (const path of [store, join(store, "private", "upper")]) {
        expect(pathAccess(parent, path)).toEqual({ access: "hidden", by: "identity" });
        expect(grantAt(parent, path)).toBeNull();
      }
    }
  });

  posixIt("本人沙箱端到端：ownRun 用上授权，不存在的目录进提示而不挂载", async () => {
    setSandboxSupportForTests({ ok: true, bwrap: "/usr/bin/bwrap" });
    const granted = join(outside, "end-to-end");
    mkdirSync(granted);
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: OWNER, path: granted, access: "ro", home });
    await addGrant(app, OWNER, { scopeKind: "user", scopeId: OWNER, path: join(outside, "missing"), access: "ro", home });
    app.config.agents.ownSandbox.mode = "require";
    const cwd = join(home, "work");
    mkdirSync(cwd);
    const profile = { id: "fixture", transport: "acp", command: process.execPath, args: [], env: {} } as never;
    const { box, note } = await ownRun(app, profile, cwd, false, "run-own", { userId: OWNER, spaceId: "personal" });
    expect(box!.plan.ro).toContain(granted);
    expect(box!.plan.ro).not.toContain(join(outside, "missing"));
    expect(note).toContain("本轮跳过这台机器上不存在的授权路径");
  });
});

describe("发卡：offerSandboxGrant", () => {
  const runId = async () => (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  posixIt("临时文件和凭据写入不发卡，已有旧卡同意后也不落授权", async () => {
    const input = { runId: await runId(), subject: "ann", need: "write" as const, program: "acme", why: "只读", home };
    for (const name of [".credentials.json.123456789.tmp", "save.tmp", ".tmp-7nf012", "state.tmp.72345", "token.json", ".secrets/key"]) {
      const path = join(outside, name);
      expect(await offerSandboxGrant(app, { ...input, path }), name).toBe("unavailable");
      await expect(() => addGrant(app, OWNER, { path, access: "rw", scopeKind: "user", scopeId: "ann", home })).rejects.toThrow(/临时|凭据/);
    }
    expect(await offerSandboxGrant(app, { ...input, path: outside, why: "refresh token failed" })).toBe("unavailable");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
    const path = join(outside, "notes.md");
    writeFileSync(path, "");
    expect(await offerSandboxGrant(app, { ...input, path })).toBe("asked");
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.question).toContain("这个文件长期");
    const row = (await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))!;
    await run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...JSON.parse(row.context), path: path + ".tmp", target: undefined }), ask.id);
    await answerAsk(app, ask.id, { by: OWNER, choice: 1 });
    expect(await listGrants(app)).toEqual([]);
    expect((await listAsks(app, { status: "answered" }))[0].result).toContain("临时文件");
  });

  posixIt("授权目录被换成指向其他位置的链接，不能跟着链接挂入", async () => {
    const path = join(outside, "shared");
    mkdirSync(path);
    await addGrant(app, OWNER, { path, scopeKind: "user", scopeId: "ann", access: "rw", home });
    rmSync(path, { recursive: true });
    symlinkSync(outside, path);
    const plan = await applyGrants(app, { userId: "ann", home });
    expect(plan.rw).toEqual([]);
    expect(plan.skipped[0].reason).toContain("指向已改变");
  });

  posixIt("同一（用户、路径）待回答时不重复问；选不行后七天内不再问", async () => {
    const dir = join(outside, "asked");
    mkdirSync(dir);
    const input = { runId: await runId(), subject: "ann", spaceId: "space-a", path: dir, need: "write" as const, program: "acme", why: "Read-only file system", home };
    expect(await offerSandboxGrant(app, input)).toBe("asked");
    expect(await offerSandboxGrant(app, input)).toBe("again");
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.options.map(o => o.label)).toEqual(["让他的运行可以读", "让他的运行可以读写", "这个空间的运行都可以读", "不行"]);
    await answerAsk(app, ask.id, { by: OWNER, choice: ask.options.length - 1 });
    const [saved] = await all<{ context: string }>(app.db, "select context from asks where id=?", ask.id);
    const context = JSON.parse(saved.context);
    await run(app.db, "update asks set context=? where id=?", JSON.stringify(context, null, 2), ask.id);
    expect(await offerSandboxGrant(app, input)).toBe("refused");
    // Outside the seven-day window the same path can be asked again.
    await run(app.db, "update asks set answered_at = ? where id = ?", new Date(Date.now() - 8 * 86_400_000).toISOString(), ask.id);
    expect(await offerSandboxGrant(app, input)).toBe("asked");
  });

  posixIt("读请求不给读写选项；本人运行时卡片换成“我”的措辞，范围是本人", async () => {
    const dir = join(outside, "read-only-card");
    mkdirSync(dir);
    await offerSandboxGrant(app, { runId: await runId(), subject: OWNER, spaceId: "personal", path: dir, need: "read", program: "acme", why: "denied", home });
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.options.map(o => o.label)).toEqual(["让我的运行可以读", "这个空间的运行都可以读", "不行"]);
    expect(ask.question).toContain("你的运行");
  });

  posixIt("不能授权的路径直接返回 unavailable，不发卡", async () => {
    expect(await offerSandboxGrant(app, { runId: await runId(), subject: "ann", path: join(home, ".ssh"), need: "read", program: "acme", why: "", home })).toBe("unavailable");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  });

  posixIt("卡片各选项写出对应范围的授权", async () => {
    const dir = join(outside, "choices");
    mkdirSync(dir);
    await offerSandboxGrant(app, { runId: await runId(), subject: "ann", spaceId: "space-a", path: dir, need: "write", program: "acme", why: "", home });
    let ask = (await listAsks(app, { status: "pending" }))[0];
    await answerAsk(app, ask.id, { by: OWNER, choice: 0 });
    expect(await grantsFor(app, { userId: "ann" })).toMatchObject([{ scopeKind: "user", scopeId: "ann", access: "ro" }]);
    await revokeGrant(app, OWNER, (await listGrants(app))[0].id);

    await offerSandboxGrant(app, { runId: await runId(), subject: "ann", spaceId: "space-a", path: dir, need: "write", program: "acme", why: "", home });
    ask = (await listAsks(app, { status: "pending" }))[0];
    await answerAsk(app, ask.id, { by: OWNER, choice: 1 });
    expect(await grantsFor(app, { userId: "ann" })).toMatchObject([{ scopeKind: "user", scopeId: "ann", access: "rw" }]);
    await revokeGrant(app, OWNER, (await listGrants(app))[0].id);

    const spaceRun = await runId();
    await offerSandboxGrant(app, { runId: spaceRun, subject: "ann", spaceId: "space-a", path: dir, need: "write", program: "acme", why: "", home });
    ask = (await listAsks(app, { status: "pending" }))[0];
    await answerAsk(app, ask.id, { by: OWNER, choice: 2 });
    expect(await grantsFor(app, { userId: "ann", spaceId: "space-a" })).toMatchObject([{ scopeKind: "space", scopeId: "space-a", access: "ro" }]);
    // The run that asked gets an event recording the grant.
    expect(await one(app.db, "select 1 from run_events where run_id = ? and json_extract(data, '$.sandboxGrant') is not null", spaceRun)).toBeTruthy();
  });
});

describe("成员账号沙箱的挂载计划", () => {
  posixIt("成员的额外挂载在路径缺失、生效和撤销时都保留原工作目录与命令权限", async () => {
    setSandboxSupportForTests({ ok: true, bwrap: "/usr/bin/bwrap" });
    try {
      await createUser(app, { id: "ann", name: "成员 A" });
      await ensureAccountHome(app, "ann");
      await run(app.db, "insert or replace into kv(key, value) values(?, ?)", "agent_account:ann:codex",
        JSON.stringify({ state: "logged-in", user: "ann", checkedAt: new Date().toISOString() }));
      const shared = join(outside, "member-shared");
      const input = { actor: { role: "assistant" as const }, spaceId: personalSpaceId("ann"), runId: null, userId: "ann", profileId: "codex" };
      const check = async (active: boolean) => {
        const prep = await prepareRun(app, input);
        try {
          const agent = sandboxView({ profile: prep.profile, workspace: prep.workspace! })!;
          const command = sandboxView((await toolContextForToken(app, prep.token))!.commandSandbox)!;
          expect(pathAccess(agent, prep.cwd).access).toBe("rw");
          expect(pathAccess(command, prep.cwd).access).toBe("ro");
          for (const view of [agent, command]) {
            expect(view.grants).toMatchObject(active ? [{ path: shared, access: "rw" }] : []);
            expect(view.rw.includes(shared)).toBe(active);
          }
        } finally { await revokeToolToken(prep.token); }
      };
      await check(false);
      const grant = await addGrant(app, OWNER, { scopeKind: "user", scopeId: "ann", path: shared, access: "rw", home });
      await check(false);
      mkdirSync(shared);
      await check(true);
      const overlap = await prepareRun(app, { ...input, cwd: shared });
      try {
        expect(overlap.workspace?.rw).toContain(shared);
        const executor = (await toolContextForToken(app, overlap.token))!.commandSandbox!;
        expect(executor.workspace.ro).toContain(shared);
        expect(executor.workspace.rw).not.toContain(shared);
      } finally { await revokeToolToken(overlap.token); }
      const limited = await prepareRun(app, { ...input, worktrees: [], worktreeAccess: "read" });
      try {
        expect(limited.workspace?.rw).toEqual([shared]);
        expect(limited.workspace?.ro).toEqual([]);
      } finally { await revokeToolToken(limited.token); }
      await revokeGrant(app, OWNER, grant.id);
      await check(false);
    } finally { setSandboxSupportForTests(undefined); }
  });

  it.skipIf(!sandboxSupport().ok)("成员的评审和受保护命令只在已授权的忽略目录及工作区外写回", async () => {
    const { userId: host } = await hostAccount(app);
    const userId = (await createUser(app, { id: "reader", name: "成员 A" })).id;
    await ensureAccountHome(app, userId);
    const base = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    const account = await localAccount(app, userId, base.id);
    const cwd = join(outside, "repo"), nested = join(cwd, "nested"), report = join(outside, "report");
    const cache = join(cwd, "cache"), reference = join(cwd, "reference");
    for (const dir of [nested, cache, reference]) mkdirSync(dir, { recursive: true });
    writeFileSync(report, "");
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, ".gitignore"), "cache/\nreference/\n");
    for (const dir of [cache, reference]) writeFileSync(join(dir, "seed"), "");
    await createSpace(app, { id: "example", name: "示例库", kind: "repo", rootPath: cwd });
    const script = 'for path in changed nested/changed reference/changed; do (echo "$label" >> "$path") 2>/dev/null || :; done; echo "$label" >> cache/log; echo "$label" >> "$1"';
    writeFileSync(join(outside, "sample-check"), "#!/bin/sh -e\nlabel=command\n" + script + "\n", { mode: 0o755 });
    vi.stubEnv("PATH", outside + ":" + process.env.PATH);
    app.config.security.protectedCommands = [{ name: "sample-check", state: [], loginEnv: [] }];
    const spaceId = personalSpaceId(userId);
    const runId = (await createRun(app, { userId, kind: "code", spaceId, title: "评审" })).id;
    const input = { userId, runId, spaceId, cwd, actor: { role: "reviewer" as const }, reviewCheck: true, profile: { ...base, ownAccount: account },
      worktreeAccess: "read" as const, worktrees: [{ space: "example", path: cwd, base: "base", branch: "topic" }] };
    const before = await prepareRun(app, input);
    try { expect(before.workspace?.rw).not.toContain(cache); }
    finally { await revokeToolToken(before.token); }
    for (const path of [cwd, nested, report]) await addGrant(app, host, { scopeKind: "user", scopeId: userId, access: "rw", path, home: account.home });
    await addGrant(app, host, { scopeKind: "user", scopeId: userId, access: "ro", path: reference, home: account.home });
    const prep = await prepareRun(app, input);
    try {
      const p = await launchRun(prep.profile, { ...prep, app, runId }, sandbox =>
        launch("/bin/sh", ["-ec", "label=agent; " + script + '; sample-check "$1"', "sh", report], { cwd, sandbox, workspace: prep.workspace, env: prep.mcp.env }));
      let stderr = "";
      p.stderr.on("data", chunk => stderr += chunk);
      expect((await once(p, "close"))[0], stderr).toBe(0);
      for (const dir of [cwd, nested, reference]) expect(existsSync(join(dir, "changed"))).toBe(false);
      for (const file of [report, join(cache, "log")]) expect(readFileSync(file, "utf8")).toBe("agent\ncommand\n");
      expect((await listGrants(app)).map(g => g.hits)).toEqual([1, 1, 1, 1]);
    } finally { await revokeToolToken(prep.token); }
  });
});

describe("接口权限", () => {
  posixIt("只有本人能列和撤销授权；状态接口带授权计数", async () => {
    const dir = join(outside, "api");
    mkdirSync(dir);
    const grant = await addGrant(app, OWNER, { scopeKind: "all", path: dir, access: "ro", home });
    await createUser(app, { id: "ann", name: "成员 A" });
    const ownerToken = await createApiToken(app, OWNER, "test");
    const memberToken = await createApiToken(app, "ann", "test");
    const get = (token: string) => fetch(app.baseUrl + "/api/security/sandbox/grants", { headers: { authorization: `Bearer ${token}` } });
    expect((await get(memberToken)).status).toBe(403);
    const ok = await get(ownerToken);
    expect(ok.status).toBe(200);
    expect((await ok.json()).grants).toMatchObject([{ id: grant.id, scopeKind: "all" }]);
    const del = (token: string) => fetch(app.baseUrl + `/api/security/sandbox/grants/${grant.id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    expect((await del(memberToken)).status).toBe(403);
    expect((await del(ownerToken)).status).toBe(200);
    const status = await (await fetch(app.baseUrl + "/api/security/sandbox", { headers: { authorization: `Bearer ${ownerToken}` } })).json();
    expect(status.grants).toBe(0);
  });
});

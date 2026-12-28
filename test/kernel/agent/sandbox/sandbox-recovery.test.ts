import { once } from "node:events";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { spaceDir } from "../../../../src/core/spaces.ts";
import { all, run } from "../../../../src/core/db.ts";
import { ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { codexArgs, runCli } from "../../../../src/kernel/agent/backends/cli.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { launch, SandboxStartError } from "../../../../src/kernel/agent/host/spawn.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { flushTroubles } from "../../../../src/kernel/agent/run/run-trouble.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/prepare.ts";
import { accountOf, egressSupport, refreshSandboxSupport, sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { addGrant, listGrants, offerSandboxGrant, revokeGrant } from "../../../../src/kernel/agent/sandbox/sandbox-grants.ts";
import { probeSandbox, recheckSandboxes } from "../../../../src/kernel/agent/sandbox/sandbox-recovery.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { testApp, testHome } from "../../../helpers.ts";

const support = sandboxSupport();
const networkSupport = egressSupport();
const userId = "reader", spaceId = personalSpaceId(userId), profileId = "codex";
let app: Awaited<ReturnType<typeof testApp>>, root: string, optional: string, calls: string, fault: string;
const log = () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
const tokens: string[] = [];
async function prepare(cwd?: string, role: "assistant" | "coder" = "assistant") {
  const runId = (await createRun(app, { userId, spaceId, kind: "ask", title: "测试", input: {} })).id;
  const prep = await prepareRun(app, { userId, spaceId, runId, cwd, profileId, actor: { role } });
  tokens.push(prep.token);
  return { ...prep, app, runId, ownSandbox: prep.isolation.box };
}
async function grant() {
  return addGrant(app, "owner", { scopeKind: "user", scopeId: userId, access: "rw", path: optional, home: root });
}

async function launchTestCli(req: Awaited<ReturnType<typeof prepareRun>>, runId: string, marker: string, write: string) {
  const script = [
    'const fs = require("node:fs")',
    'if (fs.existsSync(process.argv[1])) process.exit(1)',
    write,
    'const dirs = process.argv.filter((_, i, a) => a[i - 1] === "--add-dir")',
    'console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text:JSON.stringify(dirs)}}))',
  ].join(";");
  const profile = { ...req.profile, source: "codex", transport: "codex-cli" as const, args: ["-e", script, "--", marker] };
  const input = { app, runId, cwd: req.cwd, mcp: req.mcp, prompt: "test", allowWrites: req.allowWrites, workspace: req.workspace, ownSandbox: req.isolation.box };
  expect(codexArgs(profile, input).includes(optional)).toBe(req.allowWrites);
  rmSync(optional, { recursive: true });
  const result = await runCli(profile, input, () => {});
  const dirs = JSON.parse(result.text);
  expect(dirs).not.toContain(optional);
  if (req.allowWrites) expect(dirs).toContain(req.isolation.box?.runDir ?? req.mcp.env?.OMEM_RUN_DIR);
  else expect(dirs).toEqual([]);
  if (req.isolation.box) expect(dirs).not.toContain(req.isolation.box.artifactDir);
}

describe.skipIf(process.platform !== "linux")("启动前探测与恢复", () => {
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(process.cwd(), ".sandbox-check-")));
    optional = join(root, "extra");
    mkdirSync(optional);
    calls = join(root, "calls");
    fault = join(root, "fault");
    vi.stubEnv("HOME", root);
    const bwrap = join(root, "bwrap");
    writeFileSync(bwrap, [
      "#!/bin/sh", "set -e", 'test -z "$OMEM_TOKEN" && test -z "$DEMO_SECRET" || exit 9',
      'plan=base', 'while [ "$1" != -- ]; do',
      '  if [ "$1" = "' + optional + '" ]; then plan=extra; fi',
      '  shift', 'done', 'shift', 'if [ "$1" = /usr/bin/test ]; then exec "$@"; fi',
      'test "$1" = /bin/true && test "$#" = 1 || exit 10',
      'echo "$plan" >> "' + calls + '"',
      'failure=$(cat "' + fault + '" 2>/dev/null || true)',
      'if [ "$failure" = slow ]; then sleep 0.15; fi',
      'if [ "$failure" = "$plan" ] || [ "$failure" = all ]; then echo "bwrap: mount failed" >&2; exit 1; fi',
    ].join("\n"), { mode: 0o700 });
    setSandboxSupportForTests({ ok: true, bwrap });
    app = await testApp(await testHome({ agents: { profiles: [{ id: profileId, command: process.execPath, transport: "acp", env: { DEMO_SECRET: "fixture" } }] } }));
    app.baseUrl = "http://127.0.0.1:1";
    await createUser(app, { id: userId, name: "成员甲" });
    await ensureAccountHome(app, userId);
    mkdirSync(spaceDir(app, spaceId), { recursive: true });
    await run(app.db, "insert into kv(key,value) values(?,?)", "agent_account:reader:codex", JSON.stringify({ state: "logged-in" }));
  });
  afterEach(async () => {
    for (const token of tokens.splice(0)) await revokeToolToken(token);
    await flushTroubles(app);
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    setSandboxSupportForTests(undefined);
  });

  it("在实际挂载计划里只核对工具能否执行，绝不运行工具脚本", async () => {
    const req = await prepare();
    const marker = join(root, "ran"), program = join(root, "project tool");
    writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
    const input = { sandbox: accountOf(req.profile), ownSandbox: req.ownSandbox, cwd: req.cwd,
      env: { ...req.profile.env, ...req.mcp.env }, workspace: { ...req.workspace!, requiredTools: [process.execPath, program] } };
    await probeSandbox(req.profile.command, input);
    expect(existsSync(marker)).toBe(false);
    input.workspace.requiredTools.push(join(root, "missing"));
    await expect(probeSandbox(req.profile.command, input)).rejects.toThrow("看不到本轮需要的工具");
  });

  it("额外挂载失败，基础预检通过后只启动一次，命令不继承附加权限", async () => {
    await grant();
    const req = await prepare();
    const commands = (await toolContextForToken(app, req.token))!.commandSandbox!;
    expect(commands.workspace.rw).toContain(optional);
    writeFileSync(fault, "extra");
    const start = vi.fn(() => new ChildProcess());
    await launchRun(req.profile, req, start);
    expect(log()).toEqual(["extra", "base"]);
    expect(start).toHaveBeenCalledOnce();
    expect(req.workspace!.rw).toEqual([req.cwd]);
    expect(commands.workspace.ro).toEqual([req.cwd]);
    expect(commands.workspace.rw).not.toContain(optional);
    expect(commands.workspace.privateTmp).toBe(req.workspace!.privateTmp);
    expect((await listGrants(app))[0]).toMatchObject({ hits: 0, revokedAt: null });
    expect((await runEvents(app, req.runId)).some(e => (e.data as { sandboxRecovery?: string }).sandboxRecovery === "minimal")).toBe(true);
    rmSync(fault);
    const next = await prepare();
    await launchRun(next.profile, next, start);
    expect(next.workspace!.rw).toContain(optional);
    expect((await listGrants(app))[0].hits).toBe(1);
  });

  it("连续失败暂停同一配置，其他工作目录可用，定期探测通过后恢复", async () => {
    const start = vi.fn(() => new ChildProcess());
    const attempt = async (cwd?: string) => {
      const req = await prepare(cwd);
      return launchRun(req.profile, req, start);
    };
    writeFileSync(fault, "all");
    await expect(attempt()).rejects.toThrow("mount failed");
    await expect(attempt()).rejects.toThrow(SandboxStartError);
    rmSync(fault);
    await expect(attempt()).rejects.toThrow("暂停");
    expect(log()).toHaveLength(2);
    expect(start).not.toHaveBeenCalled();
    await attempt(optional);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await recheckSandboxes(app);
      expect(log()).toHaveLength(4);
    } finally { vi.useRealTimers(); }
    await attempt();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("附加挂载连续失败只暂停附加部分，复查成功后立即恢复。并发复查只做一次", async () => {
    await grant();
    const start = vi.fn(() => new ChildProcess());
    const attempt = async () => {
      const req = await prepare();
      await launchRun(req.profile, req, start);
      return req.workspace!.rw;
    };
    writeFileSync(fault, "extra");
    expect(await attempt()).not.toContain(optional);
    expect(await attempt()).not.toContain(optional);
    rmSync(fault);
    expect(await attempt()).not.toContain(optional);
    expect(log()).toEqual(["extra", "base", "extra", "base", "base"]);
    expect((await listGrants(app))[0].hits).toBe(0);
    await flushTroubles(app);
    expect(await all(app.db, "select distinct code, severity from incidents where area='sandbox'")).toEqual([{ code: "sandbox-minimal", severity: "warn" }]);
    expect(await all(app.db, "select title from notifications where title like '%沙箱%'")).toEqual([{ title: "已跳过附加挂载，基础沙箱预检通过" }]);
    await Promise.all([recheckSandboxes(app), recheckSandboxes(app)]);
    expect(log()).toHaveLength(6);
    expect(await attempt()).toContain(optional);
    expect(start).toHaveBeenCalledTimes(4);
    expect((await listGrants(app))[0].hits).toBe(1);
  });

  it("不能用普通空间的预检结果解除其他工作目录的暂停", async () => {
    const start = vi.fn(() => new ChildProcess());
    const attempt = async () => {
      const req = await prepare(optional);
      return launchRun(req.profile, req, start);
    };
    writeFileSync(fault, "all");
    await expect(attempt()).rejects.toThrow(SandboxStartError);
    await expect(attempt()).rejects.toThrow(SandboxStartError);
    rmSync(fault);
    await recheckSandboxes(app, true);
    await expect(attempt()).rejects.toThrow("暂停");
    expect(log()).toHaveLength(2);
    expect(start).not.toHaveBeenCalled();
  });

  it("预检期间授权撤销，改用基础方案。取消时不降级，不重试已启动的后端", async () => {
    const extra = await grant(), start = vi.fn(() => new ChildProcess());
    const req = await prepare();
    writeFileSync(fault, "slow");
    const pending = launchRun(req.profile, req, start);
    await vi.waitFor(() => expect(log()).toContain("extra"));
    await revokeGrant(app, "owner", extra.id);
    await pending;
    expect(log()).toEqual(["extra", "base"]);
    expect(req.workspace!.rw).not.toContain(optional);
    const next = await prepare();
    const controller = new AbortController();
    const aborted = launchRun(next.profile, { ...next, signal: controller.signal }, start);
    controller.abort(new Error("cancelled"));
    await expect(aborted).rejects.toThrow("cancelled");
    expect(start).toHaveBeenCalledOnce();
    rmSync(fault);
    const onceStarted = vi.fn(() => { throw new SandboxStartError("after start"); });
    const final = await prepare();
    await expect(launchRun(final.profile, final, onceStarted)).rejects.toThrow("after start");
    expect(onceStarted).toHaveBeenCalledOnce();
  });

  it("授权卡答复后立即检查成员和空间，不启动 Agent、不记授权命中", async () => {
    const req = await prepare();
    expect(await offerSandboxGrant(app, { runId: req.runId, subject: userId, profileId, spaceId, home: accountOf(req.profile)!.home,
      path: optional, program: "sample", why: "只读", need: "write" })).toBe("asked");
    const [ask] = await listAsks(app, { status: "pending" });
    await answerAsk(app, ask.id, { by: "owner", choice: 1 });
    expect(log()).toEqual(["extra"]);
    expect((await listGrants(app))[0].hits).toBe(0);
    expect((await listAsks(app, { status: "answered" }))[0].result).toContain("预检通过");
  });

  it("本人沙箱遇到无效的额外可写目录时仍保持原工作区只读，配置不变", async () => {
    mkdirSync(join(root, "home"));
    vi.stubEnv("HOME", join(root, "home"));
    app.config.agents.ownSandbox = { mode: "require", writable: [optional], hidden: [] };
    const runId = (await createRun(app, { userId: "owner", spaceId: "personal", kind: "ask", title: "测试", input: {} })).id;
    const cwd = join(root, "work");
    mkdirSync(cwd);
    const req = await prepareRun(app, { userId: "owner", spaceId: "personal", runId, cwd, profileId, actor: { role: "assistant" } });
    tokens.push(req.token);
    const commands = (await toolContextForToken(app, req.token))!.commandSandbox!;
    expect(req.isolation.box!.plan.ro).toContain(cwd);
    expect(commands.workspace.rw).toContain(optional);
    writeFileSync(fault, "extra");
    await launchRun(req.profile, { ...req, app, runId, ownSandbox: req.isolation.box }, (_member, own) => {
      expect(own!.plan.ro).toContain(cwd);
      expect(own!.plan.rw).not.toContain(optional);
      expect(own!.plan.rw).not.toContain(cwd);
      return new ChildProcess();
    });
    expect(commands.workspace.rw).not.toContain(optional);
    expect(commands.workspace.ro).toContain(cwd);
    expect(app.config.agents.ownSandbox.writable).toEqual([optional]);
  });

  it("去掉只读子挂载会让它跟着父目录变可写时，拒绝降级", async () => {
    await addGrant(app, "owner", { scopeKind: "user", scopeId: userId, access: "ro", path: optional, home: root });
    const req = await prepare(root);
    writeFileSync(fault, "extra");
    const start = vi.fn(() => new ChildProcess());
    await expect(launchRun(req.profile, req, start)).rejects.toThrow(SandboxStartError);
    expect(log()).toEqual(["extra"]);
    expect(start).not.toHaveBeenCalled();
  });

  it("启动时隔离探测暂时失败，一分钟后自动复查，手动刷新也能立即恢复", () => {
    const binary = join(root, "support");
    vi.stubEnv("OMEM_BWRAP", binary);
    refreshSandboxSupport();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(sandboxSupport().ok).toBe(false);
      writeFileSync(binary, '#!/bin/sh\nif [ "$1" = --unshare-net ]; then exit 1; fi\necho "--bind-fd --ro-bind-fd"\n', { mode: 0o700 });
      expect(sandboxSupport().ok).toBe(false);
      vi.setSystemTime(Date.now() + 61_000);
      expect(sandboxSupport().ok).toBe(true);
      expect(egressSupport().ok).toBe(false);
      writeFileSync(binary, '#!/bin/sh\necho "--bind-fd --ro-bind-fd"\n');
      expect(egressSupport().ok).toBe(false);
      vi.setSystemTime(Date.now() + 61_000);
      expect(egressSupport().ok).toBe(true);
      rmSync(binary);
      refreshSandboxSupport();
      expect(sandboxSupport().ok).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.skipIf(!support.ok)("真实挂载在准备后消失，只在原工作区执行一次，保留隔离和授权记录", async () => {
    setSandboxSupportForTests(support);
    const marker = join(app.home, "private-marker");
    writeFileSync(marker, "hidden");
    await grant();
    const req = await prepare(undefined, "coder");
    expect(req.allowWrites).toBe(true);
    expect(req.workspace!.rw).toContain(optional);
    await launchTestCli(req, req.runId, marker, 'fs.appendFileSync("output", "once")');
    expect(readFileSync(join(req.cwd, "output"), "utf8")).toBe("once");
    expect(req.workspace!.rw).toEqual([req.cwd]);
    expect((await toolContextForToken(app, req.token))!.commandSandbox!.workspace.rw).not.toContain(optional);
    expect((await listGrants(app))[0]).toMatchObject({ hits: 0, revokedAt: null });
    expect((await runEvents(app, req.runId)).some(e => (e.data as { sandboxRecovery?: string }).sandboxRecovery === "minimal")).toBe(true);
  });

  it.skipIf(!support.ok).each(["assistant", "coder"] as const)("本人真实沙箱降级后仍隐藏指定目录，按角色保留工作区写权限（%s）", async role => {
    setSandboxSupportForTests(support);
    const home = join(root, "home"), cwd = join(root, "work"), hidden = join(root, "private");
    for (const dir of [home, cwd, hidden]) mkdirSync(dir);
    vi.stubEnv("HOME", home);
    const marker = join(hidden, "marker");
    writeFileSync(marker, "hidden");
    app.config.agents.ownSandbox = { mode: "require", writable: [optional], hidden: [hidden] };
    const runId = (await createRun(app, { userId: "owner", spaceId: "personal", kind: "ask", title: "测试", input: {} })).id;
    const req = await prepareRun(app, { userId: "owner", spaceId: "personal", runId, cwd, profileId, actor: { role } });
    expect(req.allowWrites).toBe(role === "coder");
    tokens.push(req.token);
    await launchTestCli(req, runId, marker, 'try { fs.writeFileSync("discard", "test") } catch (error) { if (!["EACCES", "EROFS"].includes(error.code)) throw error }');
    expect(existsSync(join(cwd, "discard"))).toBe(req.allowWrites);
    expect(req.isolation.box!.plan.rw).not.toContain(optional);
    expect((await runEvents(app, runId)).some(e => (e.data as { sandboxRecovery?: string }).sandboxRecovery === "minimal")).toBe(true);
  }, 15_000);

  it.skipIf(!networkSupport.ok)("真实沙箱降级后网络仍隔离，保留本轮出网代理", async () => {
    setSandboxSupportForTests(support);
    app.config.security.egress.mode = "all-sandboxed";
    app.baseUrl = "http://127.0.0.1:41117";
    await grant();
    const req = await prepare();
    rmSync(optional, { recursive: true });
    const child = await launchRun(req.profile, req, sandbox => {
      expect(sandbox?.network?.socket).not.toBe("/dev/null");
      expect(existsSync(sandbox!.network!.socket)).toBe(true);
      return launch(process.execPath, ["-e", [
        'const fs = require("node:fs")',
        'if (fs.readlinkSync("/proc/self/ns/net") === process.argv[1]) process.exit(1)',
        'if (!fs.statSync("/tmp/omem-egress.sock").isSocket()) process.exit(2)',
      ].join(";"), readlinkSync("/proc/self/ns/net")], { cwd: req.cwd, env: req.mcp.env, sandbox, workspace: req.workspace });
    });
    let stderr = "";
    child.stderr.on("data", bytes => { stderr += bytes; });
    expect((await once(child, "close"))[0], stderr).toBe(0);
    expect(req.workspace!.rw).toEqual([req.cwd]);
    expect((await listGrants(app))[0].hits).toBe(0);
  }, 15_000);

  it.skipIf(!support.ok)("真实沙箱内只执行一次任务，附加挂载生效，账号外私有文件不可见", async () => {
    setSandboxSupportForTests(support);
    const marker = join(app.home, "private-marker");
    writeFileSync(marker, "hidden");
    await grant();
    const req = await prepare();
    const child = await launchRun(req.profile, req, sandbox => launch(process.execPath, ["-e", [
      'const fs = require("node:fs")',
      'if (fs.existsSync(process.argv[1])) process.exit(1)',
      'fs.appendFileSync(process.argv[2], "once")',
    ].join(";"), marker, join(optional, "output")], { cwd: req.cwd, env: req.mcp.env, sandbox, workspace: req.workspace }));
    let stderr = "";
    child.stderr.on("data", bytes => { stderr += bytes; });
    expect((await once(child, "close"))[0], stderr).toBe(0);
    expect(readFileSync(join(optional, "output"), "utf8")).toEqual("once");
  });
});

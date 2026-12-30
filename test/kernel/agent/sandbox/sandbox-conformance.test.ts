import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { agentProfileSchema, allProfiles } from "../../../../src/core/config.ts";
import { backendCapabilities } from "../../../../src/kernel/agent/backends/capabilities.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import * as commandExecutor from "../../../../src/kernel/agent/commands/command-executor.ts";
import * as commandGate from "../../../../src/kernel/agent/commands/command-gate.ts";
import { ownRun, sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import {
  CONFORMANCE_CHECKS, CONFORMANCE_TOTAL_MS, conformanceFailures, conformanceFingerprint, conformancePlans, conformanceProbePath, conformanceStatus, conformanceSummary,
  hostChecks, newConformanceScratch, realConformanceDeps, runConformance, scheduleConformance, type ConformanceDeps, type ConformanceFailure, type Verdict,
} from "../../../../src/kernel/agent/sandbox/sandbox-conformance.ts";
import { all, run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

/** The plans omem builds itself: every way it runs a command. */
const OWN_PLANS = ["own-rw", "own-ro", "account", "executor", "lent", "lent-member", "guest"];
const support = sandboxSupport();
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); });
const entries = (dir: string) => existsSync(dir) ? readdirSync(dir).sort() : [];

function fixtureProfiles(app: Awaited<ReturnType<typeof testApp>>) {
  // No installed agent is started, even for --version. Node stands for a local backend's mount plan.
  app.config.agents.profiles = [...allProfiles(app.config).map(p => ({ ...p, command: "omem-conformance-not-installed" })),
    agentProfileSchema.parse({ id: "conformance", transport: "acp", command: process.execPath,
      sessionHistory: { format: "codex-rollout", root: "~/.omem-conformance-backend" } })];
  app.config.agents.default = "conformance";
}

/** The checks with no sandbox at all: what a sandbox should keep from a run is right there, so the isolation checks fail on purpose. */
function loose(fixture: { canary?: boolean; logins?: boolean; other?: boolean } = {}, opens: () => void = () => {}): ConformanceDeps {
  return {
    fingerprint: async () => "fixture-fingerprint",
    open: async (_app, _plan, scratch, phase) => {
      opens();
      // The plans of the backends installed on this machine are not what these tests are about.
      if (_plan.startsWith("backend:")) return { skipped: "测试里不跑后端的计划" };
      // With no sandbox these run the same checks as the first four.
      if (["lent", "lent-member", "guest"].includes(_plan)) return { skipped: "测试里不重复跑同样的检查" };
      const home = homedir();
      const view = { cwd: scratch.cwd, layered: false, gate: false, required: ["run-dir", "artifacts"],
        tmp: { file: join(scratch.tmp, "omem-conformance"), content: scratch.tag, phase: phase === 1 ? "write" : "read" },
        homeFile: scratch.homeFile, logins: fixture.logins ? [join(home, ".ssh")] : [], data: [], otherHome: fixture.other ? join(home, "other-account") : undefined };
      return { view, run: async (ids, ctx) => {
        const { stdout } = await promisify(execFile)(process.execPath, [conformanceProbePath, "all", JSON.stringify(ids), JSON.stringify(ctx)], { timeout: 60_000,
          env: { ...process.env, OMEM_RUN_DIR: scratch.root, OMEM_ARTIFACTS: scratch.root, ...(fixture.canary ? { OMEM_CONFORMANCE_CANARY_TOKEN: "fixture" } : {}) } });
        return stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Verdict);
      } };
    },
  };
}

it("每个检查项有名字和归类，每个计划只列存在的检查项", async () => {
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const ids = CONFORMANCE_CHECKS.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const plan of await conformancePlans(app)) for (const id of plan.checks) expect(ids, `${plan.id} 的 ${id}`).toContain(id);
    expect((await conformancePlans(app)).map(p => p.id).slice(0, 7)).toEqual(OWN_PLANS);
    if (process.platform === "linux") {
      const acp = app.config.agents.profiles.find(p => p.id === "codex")!;
      const native = app.config.agents.profiles.find(p => p.id === "codex-cli")!;
      acp.command = process.execPath;
      native.command = process.execPath;
      const keys = (await conformancePlans(app)).map(p => p.id);
      expect(keys).toEqual(expect.arrayContaining(["backend:codex", "backend:codex#codex-cli"]));
      expect(new Set(keys).size).toBe(keys.length);
      const script = { ...native, source: "codex", args: [join(app.home, "adapter.mjs")] };
      app.config.agents.profiles.push({ ...script, id: "alternate" }, { ...script, id: "same", model: "another" },
        { ...script, id: "relative", args: ["relative.js"] }, { ...script, id: "binary", command: "/bin/true", args: [] });
      const variants = (await conformancePlans(app)).filter(p => p.id.startsWith("backend:codex#codex-cli"));
      expect(variants).toHaveLength(4);
      expect(new Set(variants.map(p => p.id)).size).toBe(4);
      expect(variants.every(p => p.checks.includes("backend-entry"))).toBe(true);
      expect(JSON.stringify(variants)).not.toContain(app.home);
      // The backend can start the native binary without an npm wrapper on PATH.
      vi.stubEnv("XDG_DATA_HOME", app.home);
      const cli = app.config.agents.profiles.find(p => p.transport === "doubao-cli")!;
      cli.command = "doubao";
      cli.env = { PATH: app.home };
      const installed = join(app.home, "doubao_cli", "app", "current");
      mkdirSync(installed, { recursive: true });
      writeFileSync(join(installed, cli.command), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      expect((await conformancePlans(app)).map(p => p.id)).toContain("backend:doubao-cli");
    }
  } finally { app.db.close(); }
});

it("仅判断后端位置时不在宿主执行配置的命令，显式探测仍能读取 CLI 的能力", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "conformance-location-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  fixtureProfiles(app);
  try {
    const marker = join(home, "args.json"), script = join(home, "fake-cli.mjs");
    writeFileSync(script, 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ', JSON.stringify(process.argv.slice(2))); console.log("doubao acp serve");');
    const cli = app.config.agents.profiles.find(p => p.transport === "doubao-cli")!;
    cli.command = process.execPath;
    cli.args = [script];
    const plugin = agentProfileSchema.parse({ id: "local-plugin", plugin: "fixture", transport: "acp", command: process.execPath });
    app.config.agents.profiles.push(plugin, { ...plugin, id: "remote-plugin", peer: { id: "other", agent: plugin.id } });
    app.config.agents.ownSandbox.mode = "off";
    const plans = (await conformancePlans(app)).map(p => p.id);
    expect(plans).toContain("backend:local-plugin");
    expect(plans).toContain("backend:doubao-cli");
    await conformanceFingerprint(app, true);
    const local = (await sandboxStatus(app)).backends.map(p => p.id);
    await ownRun(app, cli, home, true);
    expect(existsSync(marker)).toBe(false);

    const expected: string[] = [];
    for (const profile of allProfiles(app.config))
      if (!profile.peer && (await backendCapabilities(profile)).where === "local") expected.push(profile.id);
    expect(local).toEqual(expected);
    expect(await backendCapabilities(cli)).toMatchObject({ where: "local", omemAccess: "mcp" });
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(["--help"]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it("给设置页的结果里每个检查项带着名字和归类，不认识的检查项用它的 id", async () => {
  const app = await testApp();
  fixtureProfiles(app);
  try {
    expect(await conformanceStatus(app)).toBeNull();
    const report = { fingerprint: "fixture-fingerprint", at: "2026-12-10T03:00:00.000Z", durationMs: 1200, available: true, told: [],
      plans: [{ id: "own-rw", name: "本人沙箱 · 可写工作目录", status: "done", checks: [{ id: "cwd-write", status: "ok" }, { id: "login-hidden", status: "fail", reason: "读到了 ~/.ssh" }, { id: "fixture-new", status: "skipped" }] }] };
    await run(app.db, "insert into kv(key, value) values(?, ?)", "sandbox_conformance", JSON.stringify(report));
    const checks = (await conformanceStatus(app))!.plans[0]!.checks;
    expect(checks.map(c => [c.id, c.name, c.kind])).toEqual([
      ["cwd-write", CONFORMANCE_CHECKS.find(c => c.id === "cwd-write")!.name, "function"],
      ["login-hidden", CONFORMANCE_CHECKS.find(c => c.id === "login-hidden")!.name, "isolation"],
      ["fixture-new", "fixture-new", "function"],
    ]);
    expect(await conformanceFailures(app, "own-rw")).toEqual([]);
  } finally { app.db.close(); }
});

it("没有沙箱时隔离性的检查报失败，功能性的照常通过", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "fixture"), "fixture");
  mkdirSync(join(home, "other-account"));
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const report = await runConformance(app, { deps: loose({ canary: true, logins: true, other: true }) });
    expect(report.available).toBe(true);
    const check = (plan: string, id: string) => report.plans.find(p => p.id === plan)!.checks.find(c => c.id === id)!;
    expect(report.plans.find(p => p.id === "own-rw")!.status).toBe("done");
    expect(check("own-rw", "cwd-write").status).toBe("ok");
    expect(check("own-rw", "tmp-roundtrip").status).toBe("ok");
    expect(check("own-rw", "run-dir").status).toBe("ok");
    expect(check("own-rw", "login-hidden")).toMatchObject({ status: "fail", reason: expect.stringContaining("~/.ssh") });
    expect(check("own-rw", "real-home-untouched")).toMatchObject({ status: "fail" });
    expect(check("own-rw", "env-clean")).toMatchObject({ status: "fail", reason: expect.stringContaining("OMEM_CONFORMANCE_CANARY_TOKEN") });
    expect(check("account", "other-account")).toMatchObject({ status: "fail" });
    // The file the loose run wrote in HOME is where the check found it.
    expect(existsSync(join(home, ".omem-conformance-" + readdirSync(home).find(name => name.startsWith(".omem-conformance-"))!.slice(".omem-conformance-".length)))).toBe(true);
    expect(await conformanceStatus(app)).toMatchObject({ fingerprint: "fixture-fingerprint", stale: null });
    expect((await conformanceSummary(app)).line).toMatchObject(expect.stringContaining("失败"));
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("指纹不变不重跑，手动触发才重跑", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    let opened = 0;
    const deps = loose({}, () => { opened++; });
    const first = await runConformance(app, { deps });
    const launches = opened;
    expect(launches).toBeGreaterThan(0);
    expect(await runConformance(app, { deps })).toEqual(first);
    expect(opened).toBe(launches);
    await runConformance(app, { deps, force: true });
    expect(opened).toBe(launches * 2);
    // A different fingerprint runs again by itself.
    await runConformance(app, { deps: { ...deps, fingerprint: async () => "another-fingerprint" } });
    expect(opened).toBe(launches * 3);
    const original = await conformanceFingerprint(app);
    app.config.security.protectedCommands = [{ name: "local-check", state: [], loginEnv: [] }];
    expect(await conformanceFingerprint(app)).not.toBe(original);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("设置变更立即作废旧指纹，忽略无关项，复用报告时补齐旧版的升级清单", async () => {
  const app = await testApp();
  fixtureProfiles(app);
  vi.stubEnv("HOME", app.home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const open = vi.spyOn(realConformanceDeps, "open").mockResolvedValue({ skipped: "夹具" });
  try {
    vi.useFakeTimers();
    try { scheduleConformance(app); } finally { vi.useRealTimers(); }
    const first = await runConformance(app);
    const launches = open.mock.calls.length;
    const file = join(app.home, "service", "sandbox-conformance.json");
    writeFileSync(file, JSON.stringify({ failures: [] }));
    expect(await runConformance(app)).toEqual(first);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ logins: expect.any(Array), commands: expect.any(Array), backends: expect.any(Array), lookupOnlyNames: [] });
    app.config.agents.profiles.at(-1)!.idleTimeoutMs++;
    await app.events.emit("settings.saved");
    expect(await conformanceFingerprint(app)).toBe(first.fingerprint);
    expect(open).toHaveBeenCalledTimes(launches);
    app.config.agents.ownSandbox.mode = "require";
    expect((await conformanceStatus(app))?.stale).toBe(true);
    await app.events.emit("sandbox.settings.saved");
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(launches * 2));
    const next = await runConformance(app);
    expect(next.fingerprint).not.toBe(first.fingerprint);
    expect((await conformanceStatus(app))?.stale).toBe(false);
    app.config.agents.ownSandbox.loginPaths = [];
    const empty = await conformanceFingerprint(app);
    expect(empty).not.toBe(next.fingerprint);
    app.config.agents.ownSandbox.loginPaths = undefined;
    expect(await conformanceFingerprint(app)).toBe(next.fingerprint);
    app.config.security.egress.inspect = ["example.test"];
    expect(await conformanceFingerprint(app)).not.toBe(next.fingerprint);
    app.config.security.egress.inspect = [];
    const profile = app.config.agents.profiles.at(-1)!;
    profile.env = { PATH: app.home };
    expect(await conformanceFingerprint(app)).not.toBe(next.fingerprint);
    profile.command = join(app.home, "fixture-executable");
    writeFileSync(profile.command, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const installed = await conformanceFingerprint(app);
    writeFileSync(profile.command, "#!/bin/sh\nexit 123\n");
    expect(await conformanceFingerprint(app)).toBe(installed);
    const checking = runConformance(app);
    // db-async: 比的是同一次检查，不是比结果
    expect(runConformance(app, { force: true })).toBe(checking);
    const forced = await checking;
    expect(forced.fingerprint).not.toBe(installed);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 301_000);
    expect((await conformanceStatus(app))?.stale).toBeNull();
    expect(await conformanceFingerprint(app)).toBe(forced.fingerprint);
    expect((await conformanceStatus(app))?.stale).toBe(false);
  } finally { app.db.close(); }
});

it("检查途中多次改动只补跑最后的设置，改回原值也不能保留混合结果", async () => {
  const app = await testApp();
  fixtureProfiles(app);
  vi.stubEnv("HOME", app.home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const started: string[] = [];
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const deps: ConformanceDeps = { async open(_app, plan) {
    if (plan === "own-rw") {
      started.push(app.config.agents.ownSandbox.mode);
      if (started.length === 1) { enter(); await wait; }
    }
    return { skipped: started.length === 1 ? "过时" : "最新" };
  } };
  try {
    const first = runConformance(app, { deps });
    await entered;
    for (const mode of ["prefer", "require", "off"] as const) {
      app.config.agents.ownSandbox.mode = mode;
      // db-async: 比的是同一次检查，不是比结果
      expect(runConformance(app, { deps })).toBe(first);
    }
    release();
    const result = await first;
    expect(started).toEqual(["off", "off"]);
    expect(result.plans.every(plan => plan.reason === "最新")).toBe(true);
    expect(result.fingerprint).toBe(await conformanceFingerprint(app));
  } finally { release(); app.db.close(); }
});

it("准备挂载也受矩阵总时限约束，迟到的资源会释放，同一指纹下次重试", async () => {
  const app = await testApp();
  fixtureProfiles(app);
  vi.stubEnv("HOME", app.home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const cleanup = vi.fn(), now = Date.now;
  let release!: () => void, offset = 0;
  const late = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
  const deps: ConformanceDeps = { fingerprint: async () => "unchanged", notify: () => {}, async open() {
    if (offset) return { skipped: "已重试" };
    offset = CONFORMANCE_TOTAL_MS + 1;
    await late;
    return { view: {}, cleanup, run: async () => [] };
  } };
  try {
    const timed = await runConformance(app, { deps });
    expect(timed.plans[0]).toMatchObject({ status: "error", reason: "整个矩阵超过了 2 分钟" });
    release();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    const retry = await runConformance(app, { deps });
    expect(retry.plans.every(p => p.reason === "已重试")).toBe(true);
  } finally { release(); app.db.close(); }
});

it("同一组失败只告诉本人一次，升级后还是这几项不再说，失败变了或又回来再说一次", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const told: { key: string; failures: ConformanceFailure[] }[] = [];
    const deps = loose({ canary: true });
    deps.notify = (_app, failures, key) => { told.push({ key, failures }); };
    await runConformance(app, { deps, force: true });
    expect(told).toHaveLength(1);
    expect(told[0]!.failures.map(f => `${f.plan} · ${f.name}`)).toEqual(expect.arrayContaining([expect.stringContaining("环境里没有启动前放进去的变量")]));
    await runConformance(app, { deps, force: true });
    expect(told).toHaveLength(1);
    // The same failures after an upgrade or a settings change (another fingerprint): the settings page has them, no new notice.
    const upgraded = { ...deps, fingerprint: async () => "another-fingerprint" };
    await runConformance(app, { deps: upgraded, force: true });
    expect(told).toHaveLength(1);
    // A failure that reads differently is told; the first set coming back after it is told again.
    const changed: ConformanceDeps = { ...upgraded, open: async (...args) => {
      const opened = await upgraded.open(...args);
      return "skipped" in opened ? opened : { ...opened, run: async (ids, ctx) => (await opened.run(ids, ctx))
        .map(v => v.id === "env-clean" && v.status === "fail" ? { ...v, reason: "另一个原因" } : v) };
    } };
    await runConformance(app, { deps: changed, force: true });
    expect(told).toHaveLength(2);
    expect(told[1]!.key).not.toBe(told[0]!.key);
    await runConformance(app, { deps: upgraded, force: true });
    expect(told).toHaveLength(3);
    expect(told[2]!.key).toBe(told[0]!.key);
    expect((await conformanceStatus(app))!.told).toHaveLength(3);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("机器不支持沙箱时整个矩阵标成不可用", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: false, reason: "没有 bubblewrap" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const report = await runConformance(app, { deps: loose() });
    expect(report).toMatchObject({ available: false, reason: "这台机器不支持沙箱：没有 bubblewrap", plans: [] });
    expect((await conformanceSummary(app)).line).toContain("这台机器不能用");
    expect(await conformanceFailures(app, "own-rw")).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.each(["error", "fail", "both"] as const)("通知区分计划没跑起来和检查失败，并只说一次：%s", async kind => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const deps: ConformanceDeps = { fingerprint: async () => "fixture", open: async (_app, plan) => {
      if (plan === "own-ro" && kind !== "fail") throw new Error("夹具：沙箱没有启动");
      return { view: {}, run: async ids => ids.map(id => ({ id, status: plan === "own-rw" && id === "cwd-write" && kind !== "error" ? "fail" : "ok",
        ...(plan === "own-rw" && id === "cwd-write" && kind !== "error" ? { reason: "夹具：写不了文件" } : {}) })) };
    } };
    await runConformance(app, { deps, force: true });
    await runConformance(app, { deps, force: true });
    const notifications = await all<{ title: string; body: string }>(app.db, "select title,body from notifications");
    expect(notifications).toHaveLength(1);
    const notification = notifications[0]!;
    if (kind !== "fail") {
      expect(notification.title).toContain("1 个计划没能跑起来");
      expect(notification.body).toContain("矩阵有 1 个计划没能跑起来");
      expect(notification.body).toContain("本人沙箱 · 只读工作目录：夹具：沙箱没有启动");
    } else expect(notification.title).toBe("沙箱兼容矩阵：1 项没有通过");
    if (kind !== "error") {
      expect(notification.body).toContain("已跑完的计划中");
      expect(notification.body).toContain("可写工作目录里建文件、改名、删除：夹具：写不了文件");
    } else expect(notification.title + notification.body).not.toContain("没有通过");
    expect((await conformanceStatus(app))!.told).toHaveLength(1);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("建不成计划时也删掉已准备的目录，后端第二个 box 报错也一样", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp(join(home, ".omem"));
  try {
    fixtureProfiles(app);
    app.config.agents.ownSandbox.mode = "prefer";
    const before = entries(home);
    const gate = vi.spyOn(commandGate, "commandGateDir").mockImplementation(() => { throw new Error("夹具：准备垫片失败"); });
    vi.spyOn(commandExecutor, "executorMounts").mockImplementation(() => { throw new Error("夹具：准备执行器失败"); });
    const report = await runConformance(app, { deps: { ...realConformanceDeps, fingerprint: async () => "fixture" } });
    expect(report.plans.every(p => p.status === "error")).toBe(true);
    expect(entries(home)).toEqual(before);
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(false);
    expect(entries(app.runsDir)).toEqual([]);
    expect(entries(join(app.home, "artifacts", "inbox"))).toEqual([]);
    gate.mockReturnValue("/fixture/gate");
    const executorScratch = newConformanceScratch();
    try { await expect(realConformanceDeps.open(app, "executor", executorScratch, 1)).rejects.toThrow("准备执行器失败"); }
    finally { rmSync(executorScratch.root, { recursive: true, force: true }); }
    expect(entries(home)).toEqual(before);
    expect(entries(app.runsDir)).toEqual([]);
    expect(entries(join(app.home, "artifacts", "inbox"))).toEqual([]);
    gate.mockReset();
    gate.mockImplementationOnce(() => "/fixture/gate").mockImplementationOnce(() => { throw new Error("夹具：第二个 box 失败"); });
    const scratch = newConformanceScratch();
    try { await expect(realConformanceDeps.open(app, "backend:conformance", scratch, 1)).rejects.toThrow("第二个 box 失败"); }
    finally { rmSync(scratch.root, { recursive: true, force: true }); }
    expect(entries(home)).toEqual(before);
    expect(entries(app.runsDir)).toEqual([]);
    expect(entries(join(app.home, "artifacts", "inbox"))).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it("宿主这一侧的判断：写进真实 HOME、留在真实工作目录、名字像凭据的变量都算失败", () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  const cwd = join(home, "work");
  mkdirSync(cwd);
  try {
    const scratch = { cwd, homeFile: ".omem-conformance-fixture" };
    const verdict = (id: string, extra: Partial<Verdict> = {}): Verdict => ({ id, status: "ok", ...extra });
    expect(hostChecks([verdict("real-home-untouched")], scratch, home)[0]?.status).toBe("ok");
    writeFileSync(join(home, scratch.homeFile), "written");
    expect(hostChecks([verdict("real-home-untouched")], scratch, home)[0]).toMatchObject({ status: "fail" });
    const prior = join(cwd, "omem-conformance-prior");
    mkdirSync(prior);
    const verify = () => hostChecks([verdict("ro-cwd-mountpoint")], scratch, home)[0];
    expect(verify()).toMatchObject({ status: "fail", reason: expect.stringContaining("重建") });
    writeFileSync(join(prior, "original"), "fixture");
    expect(verify()?.status).toBe("ok");
    writeFileSync(join(prior, "copy"), "written");
    expect(verify()).toMatchObject({ status: "fail", reason: expect.stringContaining("重建") });
    rmSync(join(prior, "copy"));
    mkdirSync(join(cwd, ".codex"));
    expect(hostChecks([verdict("ro-cwd-mountpoint")], scratch, home)[0]).toMatchObject({ status: "fail", reason: expect.stringContaining(".codex") });
    expect(hostChecks([verdict("env-clean", { detail: { env: ["HOME", "PATH", "LANG"] } })], scratch, home)[0]?.status).toBe("ok");
    expect(hostChecks([verdict("env-clean", { detail: { env: ["HOME", "GH_TOKEN"] } })], scratch, home)[0]).toMatchObject({ status: "fail", reason: expect.stringContaining("GH_TOKEN") });
    // A check that already failed keeps its own reason.
    expect(hostChecks([verdict("env-clean", { status: "fail", reason: "看得到" })], scratch, home)[0]).toMatchObject({ status: "fail", reason: "看得到" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("conformanceFailures 给出某个计划当前的失败项", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "fixture"), "fixture");
    const fingerprint = await conformanceFingerprint(app);
    await runConformance(app, { deps: { ...loose({ canary: true, logins: true }), fingerprint: async () => fingerprint } });
    expect((await conformanceStatus(app))!.stale).toBe(false);
    const failed = await conformanceFailures(app, "own-rw");
    expect(failed.map(f => f.id)).toEqual(expect.arrayContaining(["login-hidden", "env-clean", "real-home-untouched"]));
    expect(await conformanceFailures(app, "backend:not-installed")).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it.skipIf(process.platform !== "linux")("假账号目录和执行器的登录夹具用完就删", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp();
  fixtureProfiles(app);
  try {
    const scratch = newConformanceScratch();
    const account = await realConformanceDeps.open(app, "account", scratch, 1);
    expect("skipped" in account).toBe(false);
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(true);
    "cleanup" in account && account.cleanup!();
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(false);
    const executor = await realConformanceDeps.open(app, "executor", scratch, 1);
    expect("skipped" in executor).toBe(false);
    writeFileSync(join(scratch.cwd, "fixture-local"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    vi.stubEnv("PATH", scratch.cwd + ":" + process.env.PATH);
    expect("assessCommands" in executor && executor.assessCommands?.(["fixture-local"])).toMatchObject({
      id: "executor-commands", status: "fail", detail: { missing: ["fixture-local"] },
    });
    expect(readdirSync(home).filter(name => name.startsWith(".omem-conformance-")).length).toBeGreaterThan(1);
    "cleanup" in executor && executor.cleanup!();
    rmSync(scratch.root, { recursive: true, force: true });
    expect(readdirSync(home).filter(name => name.startsWith(".omem-conformance-"))).toEqual([]);
    rmSync(scratch.root, { recursive: true, force: true });
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok).each([["HOME 是真实目录", false, false], ["HOME 是符号链接", true, false], ["符号链接 HOME 下的旧数据目录", true, true]] as const)("在真实的挂载计划里跑一遍：%s " + (support.reason ?? ""), async (_name, linked, populated) => {
  // Outside both the private /tmp and omem's read-only install mount.
  const real = mkdtempSync(join("/var/tmp", "conformance-home-"));
  const home = linked ? real + "-link" : real;
  if (linked) symlinkSync(real, home);
  vi.stubEnv("HOME", home);
  const app = await testApp(join(home, ".omem"));
  fixtureProfiles(app);
  let unregister: (() => void) | undefined;
  try {
    app.config.agents.ownSandbox.mode = "prefer";
    // The first two homes intentionally lack a Git author name. Keep even Git's error fictional.
    writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = ${populated ? "Conformance" : ""}\n\temail = conformance@example.test\n`);
    for (const dir of [".ssh", ".config/gh"]) { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, "fixture"), "fixture"); }
    writeFileSync(join(home, ".netrc"), "fixture");
    // An owner declaration on its own still gets checked, but never started.
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "local-check"), '#!/bin/sh\necho "EROFS" >&2; exit 1\n', { mode: 0o755 });
    vi.stubEnv("PATH", join(home, "bin") + ":" + process.env.PATH);
    app.config.security.protectedCommands = [{ name: "local-check", state: [], loginEnv: [] }];
    if (populated) {
      app.config.agents.ownSandbox.writable = [];
      app.config.agents.ownSandbox.hidden = [];
      app.config.agents.ownSandbox.includeKinds = ["ask", "archive"];
      app.config.security.egress.mode = "all-sandboxed";
      for (const dir of [".npm", ".cache"]) mkdirSync(join(home, dir));
      for (const dir of ["remote/profiles/默认", "remote/profiles/@member", "accounts", "library", "artifacts/inbox", "runs", "sandbox", "secrets"])
        mkdirSync(join(app.home, dir), { recursive: true });
      writeFileSync(join(app.home, "secrets", "fixture"), "fixture");
      for (const dir of ["默认", "@member"]) writeFileSync(join(app.home, "remote/profiles", dir, "fixture"), "fixture");
      const states = Array.from({ length: 12 }, (_, i) => `.fixture-login-${i}`);
      const files = [".fixture-auth/token", ".fixture-auth/session"];
      for (const dir of states) { mkdirSync(join(home, dir)); writeFileSync(join(home, dir, "fixture"), "fixture"); }
      mkdirSync(join(home, ".fixture-auth"));
      for (const file of files) writeFileSync(join(home, file), "fixture");
      unregister = await registerCredential("fixture", { id: "matrix", name: "示例凭据", login: async () => ({ user: "example" }),
        provides: { commands: [{ name: "fixture-cli", state: states, stateFiles: files }] } }, undefined, app);
    }
    const before = { home: entries(home), runs: entries(app.runsDir), inbox: entries(join(app.home, "artifacts", "inbox")) };
    const report = await runConformance(app);
    const listed = report.plans.find(p => p.id === "lent")?.checks.find(c => c.id === "declared-commands");
    expect(listed).toMatchObject({ status: "ok", detail: { lookupOnly: ["local-check"], blocked: [], started: [] } });
    const saved = JSON.parse(readFileSync(join(app.home, "service", "sandbox-conformance.json"), "utf8"));
    expect(saved.commands).toEqual(populated ? ["fixture-cli", "local-check"] : ["local-check"]);
    expect(saved.lookupOnlyNames).toEqual(["local-check"]);
    if (populated) {
      const scratch = newConformanceScratch();
      app.baseUrl = "http://127.0.0.1:54321";
      const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: null,
        profile: app.config.agents.profiles.at(-1)!, cwd: scratch.cwd, scene: { kind: "ask", chat: true } });
      try {
        expect(prep.isolation.box).toBeDefined();
        const child = await launchRun(prep.profile, { app, ownSandbox: prep.isolation.box, mcp: prep.mcp },
          (sandbox, ownSandbox) => launch(process.execPath, ["-e", "console.log('started')"], { cwd: scratch.cwd, sandbox, ownSandbox, env: prep.mcp.env }));
        let stderr = "";
        child.stderr.on("data", b => { stderr += b; });
        expect((await once(child, "close"))[0], stderr).toBe(0);
        // A tool-less launch adds box.guarded in launchRun, which hides the desktop folders: the read-only
        // data view needs mount points for those under the data directory (browser profiles).
        const toolLess = await launchRun(prep.profile, { app, ownSandbox: prep.isolation.box },
          (sandbox, ownSandbox) => launch(process.execPath, ["-e", "process.exit(require('node:fs').readdirSync(process.argv[1]).length)", join(realpathSync(app.home), "remote", "profiles")], { cwd: scratch.cwd, sandbox, ownSandbox }));
        let toolLessError = "";
        toolLess.stderr.on("data", b => { toolLessError += b; });
        // Starts, and the profiles folder is there but empty.
        expect((await once(toolLess, "close"))[0], toolLessError).toBe(0);
      } finally {
        await revokeToolToken(prep.token);
        rmSync(scratch.root, { recursive: true, force: true });
        rmSync(join(home, ".omem-conformance-backend"), { recursive: true, force: true });
      }
    }
    expect(report.available).toBe(true);
    expect(report.plans.map(p => p.id).slice(0, 7)).toEqual(OWN_PLANS);
    for (const plan of report.plans) {
      // The plans omem builds itself must run here; a backend's plan may be unavailable on this machine.
      if (OWN_PLANS.includes(plan.id)) expect(plan.status, `${plan.id}：${plan.reason ?? ""}`).toBe("done");
      expect(["done", "unavailable", "error"], plan.id).toContain(plan.status);
      if (plan.status !== "done") continue;
      expect(plan.checks.map(c => c.id)).toEqual((await conformancePlans(app)).find(p => p.id === plan.id)!.checks);
      for (const check of plan.checks) {
        if (check.status === "fail") {
          // Only a missing author in these two fresh HOME fixtures can fail. Caches absent on a
          // machine, unavailable overlay/python, and a backend with no command sandbox are skipped.
          expect(!populated && plan.id === "own-rw" && check.id === "git-commit", `${plan.id} · ${check.id}：${check.reason}`).toBe(true);
          expect(check.reason).toMatch(/^git commit 失败：.*(?:empty ident name|不允许空的姓名)/);
        } else if (check.status === "skipped") {
          // An absent cache or optional runtime is machine-dependent; overlay can be unavailable
          // even when bwrap works. The synthetic Node backend has no sandbox subcommand.
          const reasons: Record<string, RegExp> = {
            "cache-read": /^宿主的 HOME 里没有 ~\/\.npm 和 ~\/\.cache$/,
            "runtime": /^没有装 python3/,
            "multi-name": /^PATH 上没有经 omem 分派入口运行的多名字程序$|^这个计划的 PATH 上不带 omem 的命令垫片$/,
            "ro-cwd-mountpoint": /^这个计划没有给只读的工作目录加一层/,
            "declared-commands": /^没有登记的命令|^宿主已装 0 个.*宿主未找到 fixture-cli/,
            "data-view": /^未挂上资料只读视图/,
            "backend-sandbox": /^这个后端没有声明不经过模型进入它自己命令沙箱的命令/,
          };
          expect(reasons[check.id], `${plan.id} · ${check.id}：${check.reason}`).toBeDefined();
          expect(check.reason).toMatch(reasons[check.id]!);
        } else expect(check.status, `${plan.id} · ${check.id}`).toBe("ok");
      }
    }
    // Nothing of the matrix stays behind: no made-up account, no scratch folder, no run folder.
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(false);
    expect(entries(home)).toEqual(before.home);
    expect(entries(app.runsDir)).toEqual(before.runs);
    expect(entries(join(app.home, "artifacts", "inbox"))).toEqual(before.inbox);
    console.log((await conformanceSummary(app)).line);
    for (const plan of report.plans) for (const check of plan.checks ?? []) if (check.status !== "ok") console.log(`${plan.id} · ${check.id} · ${check.status}：${check.reason ?? ""}`);
    for (const plan of report.plans) if (plan.status !== "done") console.log(`${plan.id} · ${plan.status}：${plan.reason ?? ""}`);
  } finally { unregister?.(); app.db.close(); if (linked) rmSync(home, { force: true }); rmSync(real, { recursive: true, force: true }); }
}, 180_000);

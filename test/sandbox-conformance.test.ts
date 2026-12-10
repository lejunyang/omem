import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { sandboxSupport, setSandboxSupportForTests } from "../src/agents/sandbox.ts";
import {
  CONFORMANCE_CHECKS, conformanceFailures, conformanceFingerprint, conformancePlans, conformanceProbePath, conformanceStatus, conformanceSummary,
  hostChecks, newConformanceScratch, realConformanceDeps, runConformance, type ConformanceDeps, type ConformanceFailure, type Verdict,
} from "../src/agents/sandbox-conformance.ts";
import { testApp } from "./helpers.ts";

const support = sandboxSupport();
afterEach(() => { vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); });

/** The checks with no sandbox at all: what a sandbox should keep from a run is right there, so the isolation checks fail on purpose. */
function loose(fixture: { canary?: boolean; logins?: boolean; other?: boolean } = {}, opens: () => void = () => {}): ConformanceDeps {
  return {
    fingerprint: async () => "fixture-fingerprint",
    open: async (_app, _plan, scratch, phase) => {
      opens();
      // The plans of the backends installed on this machine are not what these tests are about.
      if (_plan.startsWith("backend:")) return { skipped: "测试里不跑后端的计划" };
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

it("每个检查项有名字和归类，每个计划只列存在的检查项", () => {
  const app = testApp();
  try {
    const ids = CONFORMANCE_CHECKS.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const plan of conformancePlans(app)) for (const id of plan.checks) expect(ids, `${plan.id} 的 ${id}`).toContain(id);
    expect(conformancePlans(app).map(p => p.id).slice(0, 4)).toEqual(["own-rw", "own-ro", "account", "executor"]);
  } finally { app.db.close(); }
});

it("没有沙箱时隔离性的检查报失败，功能性的照常通过", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "fixture"), "fixture");
  mkdirSync(join(home, "other-account"));
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = testApp();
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
    expect(conformanceStatus(app)).toMatchObject({ fingerprint: "fixture-fingerprint", stale: null });
    expect(conformanceSummary(app).line).toMatchObject(expect.stringContaining("失败"));
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("指纹不变不重跑，手动触发才重跑", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = testApp();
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
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("同一组失败只告诉本人一次，失败变了再说一次", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = testApp();
  try {
    const told: { key: string; failures: ConformanceFailure[] }[] = [];
    const deps = loose({ canary: true });
    deps.notify = (_app, failures, key) => { told.push({ key, failures }); };
    await runConformance(app, { deps, force: true });
    expect(told).toHaveLength(1);
    expect(told[0]!.failures.map(f => `${f.plan} · ${f.name}`)).toEqual(expect.arrayContaining([expect.stringContaining("环境里没有启动前放进去的变量")]));
    await runConformance(app, { deps, force: true });
    expect(told).toHaveLength(1);
    // The same failures under another fingerprint are told again: the owner learns that the change did not fix them.
    await runConformance(app, { deps: { ...deps, fingerprint: async () => "another-fingerprint" }, force: true });
    expect(told).toHaveLength(2);
    expect(told[1]!.key).not.toBe(told[0]!.key);
    expect(conformanceStatus(app)!.told).toHaveLength(2);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it("机器不支持沙箱时整个矩阵标成不可用", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: false, reason: "没有 bubblewrap" });
  const app = testApp();
  try {
    const report = await runConformance(app, { deps: loose() });
    expect(report).toMatchObject({ available: false, reason: "这台机器不支持沙箱：没有 bubblewrap", plans: [] });
    expect(conformanceSummary(app).line).toContain("这台机器不能用");
    expect(conformanceFailures(app, "own-rw")).toEqual([]);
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
    expect(hostChecks([verdict("ro-cwd-mountpoint")], scratch, home)[0]?.status).toBe("ok");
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
  const app = testApp();
  try {
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "fixture"), "fixture");
    const fingerprint = await conformanceFingerprint(app);
    await runConformance(app, { deps: { ...loose({ canary: true, logins: true }), fingerprint: async () => fingerprint } });
    expect(conformanceStatus(app)!.stale).toBe(false);
    const failed = conformanceFailures(app, "own-rw");
    expect(failed.map(f => f.id)).toEqual(expect.arrayContaining(["login-hidden", "env-clean", "real-home-untouched"]));
    expect(conformanceFailures(app, "backend:not-installed")).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); } }, 90_000);

it.skipIf(process.platform !== "linux")("假账号目录和执行器的登录夹具用完就删", async () => {
  const home = mkdtempSync(join(tmpdir(), "conformance-home-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = testApp();
  try {
    const scratch = newConformanceScratch();
    const account = await realConformanceDeps.open(app, "account", scratch, 1);
    expect("skipped" in account).toBe(false);
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(true);
    "cleanup" in account && account.cleanup!();
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(false);
    const executor = await realConformanceDeps.open(app, "executor", scratch, 1);
    expect("skipped" in executor).toBe(false);
    expect(readdirSync(home).filter(name => name.startsWith(".omem-conformance-")).length).toBeGreaterThan(1);
    "cleanup" in executor && executor.cleanup!();
    rmSync(scratch.root, { recursive: true, force: true });
    expect(readdirSync(home).filter(name => name.startsWith(".omem-conformance-"))).toEqual([]);
    rmSync(scratch.root, { recursive: true, force: true });
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok).each([["HOME 是真实目录", false], ["HOME 是符号链接", true]] as const)("在真实的挂载计划里跑一遍：%s " + (support.reason ?? ""), async (_name, linked) => {
  const real = mkdtempSync(join(tmpdir(), "conformance-home-"));
  const home = linked ? real + "-link" : real;
  if (linked) symlinkSync(real, home);
  vi.stubEnv("HOME", home);
  const app = testApp();
  try {
    app.config.agents.ownSandbox.mode = "prefer";
    const report = await runConformance(app);
    expect(report.available).toBe(true);
    expect(report.plans.map(p => p.id).slice(0, 4)).toEqual(["own-rw", "own-ro", "account", "executor"]);
    for (const plan of report.plans) {
      // The four plans omem builds itself must run here; a backend's plan may be unavailable on this machine.
      if (["own-rw", "own-ro", "account", "executor"].includes(plan.id)) expect(plan.status, `${plan.id}：${plan.reason ?? ""}`).toBe("done");
      expect(["done", "unavailable", "error"], plan.id).toContain(plan.status);
      if (plan.status !== "done") continue;
      expect(plan.checks.map(c => c.id)).toEqual(conformancePlans(app).find(p => p.id === plan.id)!.checks);
      for (const check of plan.checks) expect(["ok", "fail", "skipped"], `${plan.id} · ${check.id}`).toContain(check.status);
    }
    // Nothing of the matrix stays behind: no made-up account, no scratch folder, no run folder.
    expect(existsSync(join(app.home, "sandbox", "conformance"))).toBe(false);
    expect(readdirSync(home).filter(name => name.startsWith(".omem-conformance-"))).toEqual([]);
    expect(readdirSync(app.runsDir).filter(name => name.startsWith("conformance-"))).toEqual([]);
    console.log(conformanceSummary(app).line);
    for (const plan of report.plans) for (const check of plan.checks ?? []) if (check.status !== "ok") console.log(`${plan.id} · ${check.id} · ${check.status}：${check.reason ?? ""}`);
    for (const plan of report.plans) if (plan.status !== "done") console.log(`${plan.id} · ${plan.status}：${plan.reason ?? ""}`);
  } finally { app.db.close(); if (linked) rmSync(home, { force: true }); rmSync(real, { recursive: true, force: true }); }
}, 180_000);

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema, configSchema } from "../../../../src/core/config.ts";
import { dbBackend, one, sqliteFilePath } from "../../../../src/core/db.ts";
import * as database from "../../../../src/kernel/db/database.ts";
import { commandSandboxArgs } from "../../../../src/kernel/agent/backends/catalog.ts";
import { sandboxGateNames } from "../../../../src/kernel/agent/command-gate/wrapper.ts";
import { assessAll, gateUpgrade, keepForGate } from "../../../../src/kernel/agent/sandbox/conformance-gate.ts";
import { assessExecutorPrograms, backendFiles, probePrograms } from "../../../../src/kernel/agent/sandbox/conformance-commands.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import type { ConformanceFailure, ConformanceReport } from "../../../../src/kernel/agent/sandbox/sandbox-conformance.ts";

const support = sandboxSupport();
const failure = (id: string, plan = "代跑命令 · 本人的登录"): ConformanceFailure => ({ plan, id, name: "检查 " + id, reason: "夹具" });
const report = (available = true): ConformanceReport => ({ fingerprint: "f", at: "", durationMs: 1, available, plans: [], told: [], ...(available ? {} : { reason: "这台机器不支持沙箱" }) });
let root: string, home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gate-"));
  home = join(root, ".omem");
  mkdirSync(home);
  vi.stubEnv("HOME", root);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
/** The matrix, answering with each list in turn. */
const matrix = (...rounds: ConformanceFailure[][]) => {
  const seen: string[] = [];
  return { seen, run: async (own: string) => { seen.push(own); return { report: report(), failures: rounds[Math.min(seen.length, rounds.length) - 1]! }; } };
};

it("只有新版本才有的失败挡住更新，现在的版本也有的不挡", async () => {
  keepForGate(home, [failure("env-clean")]);
  expect((await gateUpgrade(home, matrix([failure("env-clean")]).run)).ok).toBe(true);
  const bad = await gateUpgrade(home, matrix([failure("env-clean"), failure("home-write-layer")]).run);
  expect(bad.ok).toBe(false);
  expect(bad.lines.join("\n")).toContain("检查 home-write-layer");
  expect(bad.lines.join("\n")).not.toContain("检查 env-clean");
});

it("偶然失败的再跑一次，计划没跑起来不算新版本的问题", async () => {
  keepForGate(home, []);
  const flaky = matrix([failure("home-write-layer")], []);
  expect((await gateUpgrade(home, flaky.run)).ok).toBe(true);
  expect(flaky.seen).toHaveLength(2);
  expect((await gateUpgrade(home, matrix([failure("plan")]).run)).ok).toBe(true);
});

it("没有可对照的结果、机器不支持沙箱时不挡", async () => {
  const never = vi.fn();
  expect(await gateUpgrade(home, never)).toMatchObject({ ok: true });
  expect(never).not.toHaveBeenCalled();
  keepForGate(home, []);
  expect(await gateUpgrade(home, async () => ({ report: report(false), failures: [] }))).toEqual({ ok: true, lines: ["这台机器不支持沙箱"] });
});

it("在自己的数据目录里跑，只带沙箱相关的设置，跑完删掉", async () => {
  keepForGate(home, []);
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { ownSandbox: { mode: "require" } }, security: {}, lark: { appSecret: "fixture" } }));
  let own = "";
  await gateUpgrade(home, async dir => {
    own = dir;
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toEqual({ agents: { ownSandbox: { mode: "require" } }, security: {} });
    return { report: report(), failures: [] };
  });
  expect(own).not.toBe(home);
  expect(existsSync(own)).toBe(false);
  expect(readdirSync(root)).toEqual([".omem"]);
});

it("升级与全类型试验忽略外库连接环境，只在临时 SQLite 留下兼容报告", async () => {
  keepForGate(home, []);
  const snapshot = join(home, "service", "sandbox-conformance.json");
  const before = readFileSync(snapshot, "utf8");
  const conformance = await import("../../../../src/kernel/agent/sandbox/sandbox-conformance.ts");
  const original = conformance.runConformance;
  const external = vi.spyOn(database, "openDatabase").mockRejectedValue(new Error("不应通过服务数据库入口连接"));
  setSandboxSupportForTests({ ok: false, reason: "fixture" });
  const dirs: string[] = [];
  const check = vi.spyOn(conformance, "runConformance").mockImplementation(async (app, opts) => {
    dirs.push(app.home);
    expect(app.home).not.toBe(home);
    expect(app.config.database).toEqual({ backend: "sqlite" });
    expect(dbBackend(app.db)).toBe("sqlite");
    expect(sqliteFilePath(app.db)).toBe(join(app.home, "omem.db"));
    const result = await original(app, { ...opts, deps: { ...opts!.deps!, fingerprint: async () => "fixture" } });
    const row = await one<{ value: string }>(app.db, "select value from kv where key = ?", "sandbox_conformance");
    expect(JSON.parse(row!.value)).toMatchObject({ fingerprint: "fixture", available: false });
    return result;
  });
  try {
    vi.stubEnv("OMEM_SQL_DRIVER_DIR", join(root, "missing-driver"));
    for (const [backend, gate] of [["postgres", assessAll], ["mysql", gateUpgrade]] as const) {
      vi.stubEnv("OMEM_DATABASE_BACKEND", backend);
      vi.stubEnv("OMEM_" + backend.toUpperCase() + "_URL", backend + "://example.invalid/test");
      await gate(home);
      expect(process.env.OMEM_DATABASE_BACKEND).toBe(backend);
    }
    expect(external).not.toHaveBeenCalled();
    expect(dirs).toHaveLength(2);
    expect(dirs.some(dir => existsSync(dir))).toBe(false);
    expect(existsSync(join(home, "omem.db"))).toBe(false);
    expect(readFileSync(snapshot, "utf8")).toBe(before);
  } finally {
    check.mockRestore();
    external.mockRestore();
    setSandboxSupportForTests(undefined);
  }
});

it("全类型试验只在临时目录清空筛选，旧失败和资料读不到都不能算通过", async () => {
  const settings = JSON.stringify({ agents: { ownSandbox: { mode: "prefer", includeKinds: ["ask"], excludeKinds: ["review"], hidden: ["~/.private"] } },
    security: { egress: { mode: "strict-only" } }, other: "fixture" });
  writeFileSync(join(home, "config.json"), settings);
  keepForGate(home, [failure("login-hidden")], ["example"]);
  const complete = report();
  complete.plans = [
    { id: "own-rw", name: "可写", status: "done", checks: [{ id: "data-view", status: "ok" }] },
    { id: "own-ro", name: "只读", status: "done", checks: [{ id: "data-view", status: "ok" }] },
    { id: "backend:example", name: "示例后端", status: "done", checks: [{ id: "backend-entry", status: "ok" }, { id: "backend-sandbox", status: "skipped", reason: "留待会话验证" }] },
  ];
  const result = await assessAll(home, async (own, commands) => {
    expect(commands).toEqual(["example"]);
    expect(JSON.parse(readFileSync(join(own, "config.json"), "utf8"))).toEqual({
      agents: { ownSandbox: { mode: "require", includeKinds: [], excludeKinds: [], hidden: ["~/.private"] } },
      security: { egress: { mode: "strict-only" } },
    });
    return { report: complete, failures: [] };
  });
  expect(result.ok).toBe(true);
  expect(result.incomplete).toBe(false);
  expect(result.lines.join("\n")).toContain("留待会话验证");
  const unchecked = { ...complete, plans: complete.plans.map(p => ({ ...p, checks: p.checks.filter(c => c.id !== "backend-entry") })) };
  expect(await assessAll(home, async () => ({ report: unchecked, failures: [] }))).toMatchObject({ ok: false, incomplete: true });
  const executor = { id: "executor-commands", status: "skipped" as const, reason: "无法静态确认 example" };
  const uncertain: ConformanceReport = { ...complete, plans: [...complete.plans, { id: "executor", name: "执行器", status: "done", checks: [executor] }] };
  const trial = await assessAll(home, async () => ({ report: uncertain, failures: [] }));
  expect(trial).toMatchObject({ ok: false, incomplete: true });
  expect(trial.lines.join("\n")).toContain("无法静态确认 example");
  expect((await gateUpgrade(home, async () => ({ report: uncertain, failures: [] }))).ok).toBe(true);
  uncertain.plans.at(-1)!.checks[0] = { ...executor, status: "fail", detail: { missing: ["absent"], uncertain: ["example"] } };
  expect(await assessAll(home, async () => ({ report: uncertain, failures: [failure("executor-commands")] })))
    .toMatchObject({ ok: false, incomplete: true });
  expect((await assessAll(home, async () => ({ report: complete, failures: [failure("login-hidden")] }))).ok).toBe(false);
  keepForGate(home, [], [], [], [...complete.plans, { id: "backend:plugin" }]);
  const fewer = await assessAll(home, async () => ({ report: complete, failures: [] }));
  expect(fewer.ok).toBe(false);
  expect(fewer.incomplete).toBe(true);
  expect(fewer.lines.join("\n")).toContain("1 个后端计划本次未覆盖");
  keepForGate(home, [], [], [], complete.plans);
  complete.plans[0]!.checks[0]!.status = "skipped";
  expect((await assessAll(home, async () => ({ report: complete, failures: [] }))).ok).toBe(false);
  expect((await assessAll(home, async () => ({ report: report(false), failures: [] }))).ok).toBe(false);
  await expect(assessAll(home, async () => { throw new Error("试验中断"); })).rejects.toThrow("试验中断");
  expect(readFileSync(join(home, "config.json"), "utf8")).toBe(settings);
  expect(readdirSync(root)).toEqual([".omem"]);
});

it("没有快照、旧快照缺清单时标明覆盖不完整，仍试现有计划，不打印登录路径也不挡升级", async () => {
  const complete = report();
  complete.plans = [
    ...["own-rw", "own-ro"].map(id => ({ id, name: id, status: "done" as const, checks: [{ id: "data-view", status: "ok" as const }] })),
    { id: "backend:example", name: "示例后端", status: "done", checks: [{ id: "backend-entry", status: "ok" }] },
  ];
  const probe = vi.fn(async () => ({ report: complete, failures: [] }));
  const missing = await assessAll(home, probe);
  expect(missing).toMatchObject({ ok: false, incomplete: true });
  expect(missing.lines.join("\n")).toContain("凭据命令清单、登录遮罩清单、后端计划清单");
  expect(probe).toHaveBeenCalledOnce();
  mkdirSync(join(home, "service"));
  const file = join(home, "service", "sandbox-conformance.json");
  writeFileSync(file, JSON.stringify({ failures: [], commands: ["fixture"] }));
  const old = await assessAll(home, probe);
  expect(old).toMatchObject({ ok: false, incomplete: true });
  expect(old.lines.join("\n")).toContain("登录遮罩清单、后端计划清单");
  expect((await gateUpgrade(home, probe)).ok).toBe(true);
  writeFileSync(file, JSON.stringify({ failures: [], logins: [".fixture-login"], backends: [], commands: 1 }));
  const partial = await assessAll(home, probe);
  expect(partial).toMatchObject({ ok: false, incomplete: true });
  expect(partial.lines.join("\n")).toContain("凭据命令清单");
  expect(partial.lines.join("\n")).not.toContain(".fixture-login");
  keepForGate(home, [], [], [], complete.plans);
  expect(await assessAll(home, probe)).toMatchObject({ ok: true, incomplete: false });
});

it.skipIf(process.platform !== "linux")("静态核实后端程序和固定入口脚本，既不启动也不泄露路径", () => {
  const script = join(root, "entry with spaces.mjs"), marker = join(root, "executed");
  writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "started")`);
  const profile = agentProfileSchema.parse({ id: "example", transport: "acp", command: process.execPath, args: [script, "--serve"] });
  const files = backendFiles(profile, { file: process.execPath, prefix: [] });
  expect(files).toEqual([process.execPath, script]);
  const probe = (backendFiles: string[], unknownScript = false) => {
    const r = spawnSync(process.execPath, ["src/kernel/agent/sandbox/sandbox-conformance-probe.ts", "one", "backend-entry", JSON.stringify({ backendFiles, unknownScript })],
      { encoding: "utf8", env: { HOME: root, PATH: "/usr/bin:/bin" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(root);
    return JSON.parse(r.stdout);
  };
  expect(probe(files)).toMatchObject({ status: "ok" });
  expect(probe([process.execPath], true)).toMatchObject({ status: "skipped" });
  expect(probe([script])).toMatchObject({ status: "fail", reason: expect.stringContaining("不可执行") });
  rmSync(script);
  expect(probe(files)).toMatchObject({ status: "fail", reason: expect.stringContaining("不可读") });
  expect(probe([root])).toMatchObject({ status: "fail", reason: expect.stringContaining("不可执行") });
  expect(existsSync(marker)).toBe(false);
});

it.skipIf(process.platform !== "linux")("后端自检要收到每个目录的写入回执，空输出和只做了一半都不能通过", () => {
  const dir = join(root, "with space");
  mkdirSync(dir);
  const probe = (command: string, args: string[], cache: string) => {
    const ctx = { cwd: dir, backendSandbox: { command, args, caches: [cache] } };
    const r = spawnSync(process.execPath, ["src/kernel/agent/sandbox/sandbox-conformance-probe.ts", "one", "backend-sandbox", JSON.stringify(ctx)],
      { encoding: "utf8", env: { HOME: root, PATH: "/usr/bin:/bin", OMEM_RUN_DIR: root, OMEM_ARTIFACTS: dir } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(root);
    return JSON.parse(r.stdout);
  };
  expect(probe("/bin/true", [], dir)).toMatchObject({ status: "fail", reason: expect.stringContaining("工作目录") });
  const pass = ["-c", 'shift; exec "$@"', "fixture"];
  expect(probe("/bin/sh", pass, dir)).toMatchObject({ status: "ok" });
  expect(probe("/bin/sh", pass, join(root, "absent"))).toMatchObject({ status: "fail", reason: "后端沙箱未确认可写：缓存 1" });
  const script = join(root, "example.cjs");
  writeFileSync(script, [
    'if (process.argv[2] !== "sandbox") process.exit(1)',
    'const [cmd, ...args] = process.argv.slice(process.argv.indexOf("--") + 1)',
    'require("node:child_process").execFileSync(cmd, args, {stdio:"inherit"})',
  ].join("\n"));
  const cli = agentProfileSchema.parse({ id: "example", source: "codex", transport: "codex-cli", command: process.execPath, args: [script] });
  expect(probe(cli.command, commandSandboxArgs(cli, [dir])!, dir)).toMatchObject({ status: "ok" });
  expect(commandSandboxArgs({ ...cli, args: ["-e", "process.exit(1)"] }, [dir])).toBeUndefined();
  expect(readdirSync(dir)).toEqual([]);
});

it("命令清单全量查位置，区分宿主缺失、沙箱丢失、启动受阻和不支持版本查询，不带回原文", () => {
  const commands = Array.from({ length: 13 }, (_, i) => "example-" + i);
  for (const [i, name] of commands.entries()) {
    const answer = i === 0 ? "echo private-output; exit 2" : i === 1 ? "echo EROFS-private-output; exit 1" : "exit 0";
    writeFileSync(join(root, name), "#!/bin/sh\n" + answer + "\n", { mode: 0o755 });
  }
  const probe = (lookupOnly: boolean, lookupOnlyNames: string[] = []) => {
    const inventory = [...commands, "hidden", "../bad", "-e"].map(name => [name, join(root, name)] as const);
    const ctx = { cwd: root, ...probePrograms(inventory), missingCommands: ["absent"], lookupOnly, lookupOnlyNames };
    const r = spawnSync(process.execPath, ["src/kernel/agent/sandbox/sandbox-conformance-probe.ts", "one", "declared-commands", JSON.stringify(ctx)],
      { encoding: "utf8", env: { HOME: root, PATH: root } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("private-output");
    return JSON.parse(r.stdout);
  };
  expect(probe(false)).toMatchObject({ status: "fail", detail: {
    hidden: ["hidden"], missing: ["absent"], blocked: ["example-1"], uncertain: ["example-0"], lookupOnly: ["example-12"],
  } });
  expect(probe(true)).toMatchObject({ status: "fail", detail: { started: [], blocked: [], hidden: ["hidden"], lookupOnly: commands } });
  expect(probe(false, ["example-1"])).toMatchObject({ detail: { blocked: [], lookupOnly: ["example-1"], started: expect.arrayContaining(["example-12"]) } });
});

it("代跑不能换成同名程序，执行器排除可写位置，版本管理器只查位置，报告不带路径", () => {
  const first = join(root, "first"), second = join(root, "second"), shims = join(root, "shims");
  for (const dir of [first, second, shims]) mkdirSync(dir);
  const write = (file: string) => writeFileSync(file, "#!/bin/sh\necho called > called\n", { mode: 0o755 });
  for (const file of [join(first, "same"), join(first, "only"), join(second, "same"), join(second, "manager")]) write(file);
  symlinkSync(join(second, "manager"), join(shims, "managed"));
  vi.stubEnv("PATH", [first, second, shims].join(":"));
  const inventory = [["same", join(first, "same")], ["only", join(first, "only")], ["managed", join(shims, "managed")]] as const;
  const check = assessExecutorPrograms(inventory, [first]);
  expect(check).toMatchObject({ status: "fail", detail: { missing: ["only"], different: ["same"], uncertain: ["managed"] } });
  expect(JSON.stringify(check)).not.toContain(root);
  expect(assessExecutorPrograms(inventory, [])).toMatchObject({ status: "skipped", detail: { uncertain: ["managed"] } });
  expect(assessExecutorPrograms(inventory.slice(0, 2), [])?.status).toBe("ok");
  const entries = probePrograms(inventory);
  expect(JSON.stringify(entries)).not.toContain(root);
  rmSync(first, { recursive: true });
  const r = spawnSync(process.execPath, ["src/kernel/agent/sandbox/sandbox-conformance-probe.ts", "one", "declared-commands", JSON.stringify({ cwd: root, ...entries })],
    { encoding: "utf8", env: { HOME: root, PATH: process.env.PATH } });
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout)).toMatchObject({ status: "fail", detail: { hidden: ["same", "only"], lookupOnly: ["managed"], started: [] } });
  expect(r.stdout).not.toContain(root);
  expect(existsSync(join(root, "called"))).toBe(false);
});

it("全类型静态核对已安装的规则命令和标准登录程序，跳过专用入口和未安装的可选程序", () => {
  const first = join(root, "first"), second = join(root, "second"), shims = join(root, "shims"), called = join(root, "called");
  for (const dir of [first, second, shims, join(first, "optional")]) mkdirSync(dir);
  const program = (dir: string, name: string) => writeFileSync(join(dir, name), '#!/bin/sh\necho started > "' + called + '"\n', { mode: 0o755 });
  for (const name of ["git", "ssh", "sample", "disabled", "other-tool", "aad", "lark-cli"]) program(first, name);
  for (const name of ["git", "sample", "manager"]) program(second, name);
  symlinkSync(join(second, "manager"), join(shims, "forwarded"));
  vi.stubEnv("PATH", [first, second, shims].join(":"));
  const operationRules = ["sample", "forwarded", "optional", "absent", "disabled"].map(executable =>
    ({ id: executable, revision: 1, enabled: executable !== "disabled", match: { kind: "command", executable }, action: "approve" }));
  operationRules.push({ ...operationRules[0]!, id: "another", match: { kind: "command", executable: "sample" } });
  const tool = { id: "another-tool", revision: 1, enabled: true, match: { kind: "tool", name: "other-tool" }, action: "allow" };
  const app = { config: configSchema.parse({ security: { operationRules: [...operationRules, tool] } }) } as App;
  const names = sandboxGateNames(app);
  expect(names).not.toContain("disabled");
  expect(names).not.toContain("other-tool");
  expect(names.filter(name => name === "sample")).toHaveLength(1);
  const legacy = { config: configSchema.parse({ security: { commandRules: [{ command: "sample" }] } }) } as App;
  expect(assessExecutorPrograms([], [first], sandboxGateNames(legacy))).toMatchObject({
    status: "fail", detail: { missing: ["ssh"], different: ["git", "sample"], uncertain: [] },
  });
  const check = assessExecutorPrograms([["sample", join(first, "sample")]], [first], names);
  expect(check).toMatchObject({ status: "fail", detail: { missing: ["ssh"], different: ["sample", "git"], uncertain: ["forwarded"] } });
  expect(JSON.stringify(check)).not.toContain(root);
  expect(assessExecutorPrograms([], [], names)).toMatchObject({ status: "skipped", detail: { missing: [], different: [], uncertain: ["forwarded"] } });
  rmSync(join(shims, "forwarded"));
  expect(assessExecutorPrograms([], [], names)?.status).toBe("ok");
  vi.stubEnv("PATH", shims);
  expect(assessExecutorPrograms([], [], names)).toBeUndefined();
  expect(existsSync(called)).toBe(false);
});

it.skipIf(!support.ok)("脚本在真实的沙箱里跑完整张矩阵，不留下东西 " + (support.reason ?? ""), () => {
  const real = mkdtempSync(join("/var/tmp", "gate-home-"));
  try {
    writeFileSync(join(real, ".gitconfig"), "[user]\n\tname = Conformance\n\temail = conformance@example.test\n");
    // A command some plugin declares, installed on this machine: run for real, with no plugin loaded.
    const bin = join(real, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sample-cli"), '#!/bin/sh\nmkdir -p "$HOME/.sample-cache" && echo "sample-cli 1.0" > "$HOME/.sample-cache/version" && cat "$HOME/.sample-cache/version"\n', { mode: 0o755 });
    // A previously protected command and a newly protected one remain location checks only,
    // even where their names overlap the saved list.
    for (const name of ["local-old", "local-both", "local-new", "local-current"])
      writeFileSync(join(bin, name), "#!/bin/sh\necho EROFS >&2; exit 1\n", { mode: 0o755 });
    keepForGate(join(real, ".omem"), [], ["sample-cli", "local-old", "local-both", "local-new"], [], [], ["local-old", "local-both"]);
    const protectedCommands = ["local-both", "local-new", "local-current"].map(name => ({ name }));
    writeFileSync(join(real, ".omem", "config.json"), JSON.stringify({ security: { protectedCommands } }));
    const before = readdirSync(real).sort();
    const r = spawnSync(process.execPath, ["scripts/sandbox-gate.ts", "--home", join(real, ".omem")], { encoding: "utf8", env: { ...process.env, HOME: real, PATH: bin + ":" + process.env.PATH }, timeout: 170_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\d+ 项通过，没有新的失败/);
    expect(readdirSync(real).sort()).toEqual(before);
  } finally { rmSync(real, { recursive: true, force: true }); }
}, 180_000);

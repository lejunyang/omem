import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { codexAcpEnv } from "../../../../src/kernel/agent/backends/codex-launch.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, it, vi } from "vitest";
import { agentToolEnv, backendEnv, backendPath } from "../../../../src/agents/tool-cli.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { backendAvailable, forgetAvailability } from "../../../../src/kernel/agent/backends/availability.ts";
import { launch, npmShimTarget, resolveBackendCommand, resolveCommand } from "../../../../src/kernel/agent/host/spawn.ts";

it("前一个目录有同名子目录时，继续查找真正的程序", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-lookup-"));
  try {
    const name = process.platform === "win32" ? "fixture.exe" : "fixture";
    const first = join(root, "first"), next = join(root, "next");
    mkdirSync(join(first, name), { recursive: true });
    mkdirSync(next);
    writeFileSync(join(next, name), "fixture", { mode: 0o755 });
    expect(resolveCommand(name, { PATH: first })).toBeNull();
    expect(resolveCommand(name, { PATH: [first, next].join(delimiter) })?.file).toBe(join(next, name));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32")("项目选择另一个 Node 时，适配器和它启动的桥接程序用服务版本，仓库命令仍用项目版本", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent node-"));
  try {
    const service = join(root, "service bin"), project = join(root, "project bin");
    for (const dir of [service, project]) mkdirSync(dir);
    const executable = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), body, { mode: 0o755 });
    const adapter = "codex-acp";
    executable(project, "node", "#!/bin/sh\necho project\n");
    executable(project, adapter, "#!/bin/sh\nexit 71\n");
    executable(service, adapter, `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
console.log(process.version, execFileSync("node", ["--version"], { encoding: "utf8" }).trim(), process.argv.slice(2).join(" "));
`);
    const backendPath = [service, process.env.PATH].join(delimiter);
    const env = { PATH: [project, backendPath].join(delimiter) };
    expect(resolveCommand(adapter, env)?.file).toBe(join(project, adapter));
    expect(resolveBackendCommand(adapter, env, backendPath)).toEqual({ file: process.execPath, prefix: [join(service, adapter)] });
    expect(resolveBackendCommand("node", env, backendPath)?.file).toBe(process.execPath);
    expect(resolveBackendCommand(join(project, "node"), env, backendPath)?.file).toBe(join(project, "node"));
    const child = launch(adapter, ["review"], { cwd: root, env, backendPath });
    let output = "";
    child.stdout.on("data", buf => { output += buf; });
    expect((await once(child, "close"))[0]).toBe(0);
    expect(output.trim()).toBe(`${process.version} project review`);
    const profile = agentProfileSchema.parse({ id: "codex", transport: "acp", command: adapter });
    const nested = codexAcpEnv(profile, env, backendPath);
    const cli = spawnSync(nested.CODEX_PATH!, ["test"], { cwd: root, env: nested, encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout.trim()).toBe(`${process.version} project cli -c features.plugin_discovery_prefetch=false test`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("后端 PATH 仅保留绝对目录，Windows 合并同名变量且不接受盘符相对目录", () => {
  expect(backendPath({ Path: "/ignored" }, "linux")).toEqual({});
  expect(backendPath({ PATH: "" }, "linux")).toEqual({ PATH: "" });
  expect(backendPath({ PATH: ":.:../bin:/fixture/bin::./a:/fixture/b:", OTHER: "x" }, "linux")).toEqual({ PATH: "/fixture/bin:/fixture/b" });
  expect(Object.values(backendPath({ Path: "C:/tools;.;C:relative;;/root;D:/other" }, "win32"))).toEqual(["C:/tools;D:/other"]);
  expect(Object.values(backendPath({ pAtH: "C:/tools" }, "win32"))).toEqual(["C:/tools"]);
  const env = backendEnv({ PATH: "C:/one", Path: "D:/two", OTHER: "x" }, "win32");
  expect(Object.values(env).sort()).toEqual(["C:/one", "x"]);
});

it.skipIf(process.platform === "win32")("可用性与启动共用后端 PATH，保护和工具垫片优先，同名档案不共用结论", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-path-"));
  try {
    const service = join(root, "service"), backend = join(root, "backend"), gate = join(root, "gate");
    for (const dir of [service, backend, gate]) mkdirSync(dir);
    const fake = (dir: string, name: string, value: string) => writeFileSync(join(dir, name), "#!/bin/sh\necho " + value + "\n", { mode: 0o755 });
    fake(service, "fixture-agent", "service");
    fake(backend, "fixture-agent", "configured");
    fake(backend, "fixture-only", "only");
    fake(backend, "fixture-protected", "unprotected");
    fake(gate, "fixture-protected", "gate");
    vi.stubEnv("PATH", service);
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "fixture-only", env: { PATH: ".::" + backend, OTHER: "x" } });
    expect(await backendAvailable({ ...profile, env: {} }, root)).toBe(false);
    expect(await backendAvailable(profile, root)).toBe(true);
    expect(await backendAvailable({ ...profile, env: {} }, root)).toBe(false);
    const installed = { ...profile, command: "fixture-agent" };
    expect(await backendAvailable({ ...installed, env: {} }, root)).toBe(true);
    for (const PATH of ["", ".:relative:"]) {
      expect(await backendAvailable({ ...installed, env: { PATH } }, root)).toBe(false);
      expect(agentToolEnv(root, "", "", gate, backendPath({ PATH })).PATH).toBe([gate, join(root, "bin")].join(":"));
    }
    const env = agentToolEnv(root, "", "", gate, backendPath(profile.env));
    expect(env).not.toHaveProperty("OTHER");
    expect(env.PATH).toBe([gate, join(root, "bin"), backend].join(":"));
    const run = (cmd: string) => spawnSync(cmd, [], { cwd: root, env, encoding: "utf8" }).stdout?.trim();
    expect(run(profile.command)).toBe("only");
    expect(run(installed.command)).toBe("configured");
    expect(run("fixture-protected")).toBe("gate");
  } finally {
    forgetAvailability();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it("finds the script behind npm and pnpm .cmd shims", () => {
  const dir = mkdtempSync(join(tmpdir(), "shim-"));
  mkdirSync(join(dir, "node_modules", "x", "bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "x", "bin", "x.js"), "");
  writeFileSync(join(dir, "npm.cmd"), '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\x\\bin\\x.js" %*\r\n');
  writeFileSync(join(dir, "pnpm.cmd"), '@"%~dp0\\node.exe" "%~dp0\\node_modules\\x\\bin\\x.js" %*\r\n');
  writeFileSync(join(dir, "other.cmd"), "@echo hi\r\n");
  expect(npmShimTarget(join(dir, "npm.cmd"))).toBe(join(dir, "node_modules/x/bin/x.js"));
  expect(npmShimTarget(join(dir, "pnpm.cmd"))).toBe(join(dir, "node_modules/x/bin/x.js"));
  expect(npmShimTarget(join(dir, "other.cmd"))).toBeNull();
  // Newer packages (Claude Code) ship a native binary behind the same kind of shim.
  mkdirSync(join(dir, "node_modules", "y", "bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "y", "bin", "y.exe"), "");
  writeFileSync(join(dir, "y.cmd"), '@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\y\\bin\\y.exe"   %*\r\n');
  expect(npmShimTarget(join(dir, "y.cmd"))).toBe(join(dir, "node_modules/y/bin/y.exe"));
});

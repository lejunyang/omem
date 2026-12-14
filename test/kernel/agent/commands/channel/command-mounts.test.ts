import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../../src/core/config.ts";
import * as points from "../../../../../src/kernel/agent/commands/channel-points.ts";
import { executorMounts } from "../../../../../src/kernel/agent/commands/command-executor.ts";
import { commandMounts } from "../../../../../src/kernel/agent/commands/command-mounts.ts";
import * as cliPath from "../../../../../src/adapters/channels/lark/lark-cli-path.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../../helpers.ts";

let app: ReturnType<typeof testApp>, root: string, home: string, guarded: string;
let installed: { root: string; binary: string; script: string };

beforeEach(() => {
  app = testApp();
  root = realpathSync(mkdtempSync(join(tmpdir(), "command-channel-")));
  home = join(root, "home");
  guarded = join(root, "bin/sandbox/bin/guarded");
  const pkg = join(root, "node_modules/@larksuite/cli");
  installed = { root: pkg, binary: join(pkg, "bin/lark-cli"), script: join(pkg, "scripts/run.js") };
  for (const dir of [home, guarded, dirname(installed.binary), dirname(installed.script)]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(guarded, "lark-cli"), "wrapper");
  writeFileSync(installed.binary, "binary", { mode: 0o755 });
  writeFileSync(installed.script, "launcher");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("PATH", "");
  vi.spyOn(cliPath, "larkCliInstallation").mockReturnValue(installed);
});

afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  syncModules({ modules: { disabled: [] } });
  app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("沙箱经命令名选择扩展点，挂载和隐藏目录按字节保持原计划", () => {
  const handler = points.commandMountHandlers().find(entry => entry.command === "lark-cli")!;
  const installation = vi.spyOn(handler, "installation");
  const unrelated = vi.fn();
  vi.spyOn(points, "commandMountHandlers").mockReturnValue([{ command: "other-cli", installation: unrelated }, handler]);
  const expected = ["--tmpfs", installed.root, "--ro-bind", process.execPath, "/tmp/.omem-programs/node",
    "--ro-bind", join(guarded, "lark-cli"), installed.binary, "--ro-bind", join(guarded, "lark-cli"), installed.script];
  expect(JSON.stringify(commandMounts(guarded, ""))).toBe(JSON.stringify(expected));
  expect(installation).toHaveBeenCalledExactlyOnceWith();
  expect(unrelated).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("执行器经命令名选择扩展点，挂载、登录目录、PATH 与原计划相同", () => {
  const handler = points.commandMountHandlers().find(entry => entry.command === "lark-cli")!;
  const installation = vi.spyOn(handler, "installation");
  const unrelated = vi.fn();
  vi.spyOn(points, "commandMountHandlers").mockReturnValue([{ command: "other-cli", installation: unrelated }, handler]);
  const config = join(home, ".lark-cli"), state = join(home, ".local/share/lark-cli");
  mkdirSync(config); mkdirSync(state, { recursive: true });
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh",
    env: { LARKSUITE_CLI_USER_ACCESS_TOKEN: "fixture-token" } });
  const plan = executorMounts(app, "owner", { profile, workspace: { ro: [], rw: [] } },
    { command: "lark-cli", args: [], cwd: home }, undefined, false, false);
  expect(plan).toEqual({ home, ro: [dirname(dirname(process.execPath)), installed.binary], rw: [config, state], file: installed.binary,
    env: { HOME: home, PATH: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      LANG: process.env.LANG ?? "C", TMPDIR: "/tmp/.omem-executor-tmp", LARKSUITE_CLI_USER_ACCESS_TOKEN: "fixture-token" }, masked: [], links: [] });
  expect(installation).toHaveBeenCalledExactlyOnceWith();
  expect(unrelated).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("模块开启但依赖未安装，两个挂载入口保留原安装错误", () => {
  const error = new Error("未安装 @larksuite/cli；请重新安装 omem 依赖");
  vi.mocked(cliPath.larkCliInstallation).mockImplementation(() => { throw error; });
  expect(() => commandMounts(guarded, "")).toThrow(error);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  expect(() => executorMounts(app, "owner", { profile, workspace: { ro: [], rw: [] } },
    { command: "lark-cli", args: [], cwd: home }, undefined, false, false)).toThrow(error);
});

it.skipIf(process.platform === "win32")("模块关闭时沙箱入口保留未安装依赖异常，重新开启恢复原挂载", () => {
  const expected = commandMounts(guarded, "");
  vi.mocked(cliPath.larkCliInstallation).mockClear();
  syncModules({ modules: { disabled: ["lark"] } });
  expect(() => commandMounts(guarded, "")).toThrow("未安装 @larksuite/cli；请重新安装 omem 依赖");
  expect(cliPath.larkCliInstallation).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(commandMounts(guarded, "")).toEqual(expected);
});

it.skipIf(process.platform === "win32")("模块关闭时执行器保留未安装依赖异常，重新开启恢复原挂载", () => {
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const scope = { profile, workspace: { ro: [], rw: [] } }, call = { command: "lark-cli", args: [], cwd: home };
  const expected = executorMounts(app, "owner", scope, call, undefined, false, false);
  vi.mocked(cliPath.larkCliInstallation).mockClear();
  syncModules({ modules: { disabled: ["lark"] } });
  expect(() => executorMounts(app, "owner", scope, call, undefined, false, false)).toThrow("未安装 @larksuite/cli；请重新安装 omem 依赖");
  expect(cliPath.larkCliInstallation).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(executorMounts(app, "owner", scope, call, undefined, false, false)).toEqual(expected);
});

it.skipIf(process.platform === "win32")("PATH 上的程序是链接、目标经过链接的目录（HOME 经链接到达）：执行器里补同样的链接", () => {
  // bin/tool -> <root>/linked/py/bin/tool, with <root>/linked -> <root>/data (a HOME such as /home/me -> /data/home/me).
  const bin = join(root, "bin/local"), real = join(root, "data/py/bin");
  mkdirSync(bin, { recursive: true }); mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "tool"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(join(root, "data"), join(root, "linked"));
  symlinkSync(join(root, "linked/py/bin/tool"), join(bin, "tool"));
  vi.stubEnv("PATH", bin);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const plan = executorMounts(app, "owner", { profile, workspace: { ro: [bin, join(root, "data/py")], rw: [] } },
    { command: "tool", args: [], cwd: home }, undefined, false, false);
  expect(plan.file).toBe(join(bin, "tool"));
  expect(plan.links).toEqual([{ path: join(root, "linked"), target: join(root, "data") }]);
});

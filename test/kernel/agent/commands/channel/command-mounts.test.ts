import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../../src/core/config.ts";
import * as points from "../../../../../src/kernel/agent/commands/channel-points.ts";
import { executorMounts } from "../../../../../src/kernel/agent/commands/command-executor.ts";
import { commandMounts as steps } from "../../../../../src/kernel/agent/commands/command-mounts.ts";
import * as cliPath from "../../../../../src/adapters/channels/lark/lark-cli-path.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../../helpers.ts";

const commandMounts = (...args: Parameters<typeof steps>) => steps(...args).flat();

let app: Awaited<ReturnType<typeof testApp>>, root: string, home: string, guarded: string;
let installed: { root: string; binary: string; script: string };

beforeEach(async () => {
  app = await testApp();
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

it.skipIf(process.platform === "win32")("执行器经命令名选择扩展点，挂载、登录目录、PATH 与原计划相同", async () => {
  const handler = points.commandMountHandlers().find(entry => entry.command === "lark-cli")!;
  const installation = vi.spyOn(handler, "installation");
  const unrelated = vi.fn();
  vi.spyOn(points, "commandMountHandlers").mockReturnValue([{ command: "other-cli", installation: unrelated }, handler]);
  const config = join(home, ".lark-cli"), state = join(home, ".local/share/lark-cli");
  mkdirSync(config); mkdirSync(state, { recursive: true });
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh",
    env: { LARKSUITE_CLI_USER_ACCESS_TOKEN: "fixture-token" } });
  const plan = await executorMounts(app, "owner", { profile, workspace: { ro: [], rw: [] } },
    { command: "lark-cli", args: [], cwd: home }, undefined, false, false);
  expect(plan).toEqual({ home, ro: [dirname(dirname(process.execPath)), installed.binary], rw: [config, state], file: installed.binary,
    env: { HOME: home, PATH: [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
      LANG: process.env.LANG ?? "C", TMPDIR: "/tmp/.omem-executor-tmp", LARKSUITE_CLI_USER_ACCESS_TOKEN: "fixture-token" }, masked: [], links: [], installView: [] });
  expect(installation).toHaveBeenCalledExactlyOnceWith();
  expect(unrelated).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("模块开启但依赖未安装，两个挂载入口保留原安装错误", async () => {
  const error = new Error("未安装 @larksuite/cli；请重新安装 omem 依赖");
  vi.mocked(cliPath.larkCliInstallation).mockImplementation(() => { throw error; });
  expect(() => commandMounts(guarded, "")).toThrow(error);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  await expect(() => executorMounts(app, "owner", { profile, workspace: { ro: [], rw: [] } },
    { command: "lark-cli", args: [], cwd: home }, undefined, false, false)).rejects.toThrow(error);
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

it.skipIf(process.platform === "win32")("模块关闭时执行器保留未安装依赖异常，重新开启恢复原挂载", async () => {
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const scope = { profile, workspace: { ro: [], rw: [] } }, call = { command: "lark-cli", args: [], cwd: home };
  const expected = await executorMounts(app, "owner", scope, call, undefined, false, false);
  vi.mocked(cliPath.larkCliInstallation).mockClear();
  syncModules({ modules: { disabled: ["lark"] } });
  await expect(() => executorMounts(app, "owner", scope, call, undefined, false, false)).rejects.toThrow("未安装 @larksuite/cli；请重新安装 omem 依赖");
  expect(cliPath.larkCliInstallation).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(await executorMounts(app, "owner", scope, call, undefined, false, false)).toEqual(expected);
});

it.skipIf(process.platform === "win32")("PATH 上的程序是链接、目标经过链接的目录（HOME 经链接到达）：执行器里补同样的链接", async () => {
  // bin/tool -> <root>/linked/py/bin/tool, with <root>/linked -> <root>/data (a HOME such as /home/me -> /data/home/me).
  const bin = join(root, "bin/local"), real = join(root, "data/py/bin");
  mkdirSync(bin, { recursive: true }); mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "tool"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(join(root, "data"), join(root, "linked"));
  symlinkSync(join(root, "linked/py/bin/tool"), join(bin, "tool"));
  vi.stubEnv("PATH", bin);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const plan = await executorMounts(app, "owner", { profile, workspace: { ro: [bin, join(root, "data/py")], rw: [] } },
    { command: "tool", args: [], cwd: home }, undefined, false, false);
  expect(plan.file).toBe(join(bin, "tool"));
  expect(plan.links).toEqual([{ path: join(root, "linked"), target: join(root, "data") }]);
});

it.skipIf(process.platform === "win32")("一个程序多个名字（工具管理器的垫片）：PATH 里那个目录重建，不受保护的名字直接指向它运行的那份", () => {
  // shims/guarded-tool and shims/other-tool -> manager/multi (one native program answering to many names).
  const shims = join(root, "shims"), manager = join(root, "manager"), elsewhere = join(root, "elsewhere");
  for (const dir of [shims, manager, elsewhere, join(shims, "sub")]) mkdirSync(dir, { recursive: true });
  const multi = join(manager, "multi");
  writeFileSync(multi, "\x7fELF fixture", { mode: 0o755 });
  writeFileSync(join(elsewhere, "plain"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(shims, "regular"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(guarded, "guarded-tool"), "wrapper");
  symlinkSync(multi, join(shims, "guarded-tool"));
  symlinkSync("../manager/multi", join(shims, "other-tool"));
  symlinkSync(join(elsewhere, "plain"), join(shims, "plain"));
  symlinkSync(join(root, "missing"), join(shims, "broken"));
  const args = commandMounts(guarded, shims);
  const bind = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === multi && args[i + 2]!.startsWith("/tmp/.omem-programs/native/"));
  const native = args[bind + 2]!;
  expect(native).toMatch(/^\/tmp\/\.omem-programs\/native\/[0-9a-f]{64}$/);
  // The shared program's own path holds the dispatcher, as before.
  expect(args.join(" ")).toContain(`--ro-bind ${join(guarded, "..", "dispatch.mjs")} ${multi}`);
  expect(args.slice(0, 2)).toEqual(["--tmpfs", shims]);
  const op = (path: string) => { const i = args.indexOf(path); return args.slice(i - 2, i + 1); };
  expect(op(join(shims, "other-tool"))).toEqual(["--symlink", native, join(shims, "other-tool")]);
  expect(op(join(shims, "guarded-tool"))).toEqual(["--symlink", multi, join(shims, "guarded-tool")]);
  expect(op(join(shims, "plain"))).toEqual(["--symlink", join(elsewhere, "plain"), join(shims, "plain")]);
  expect(op(join(shims, "broken"))).toEqual(["--symlink", join(root, "missing"), join(shims, "broken")]);
  expect(args.slice(args.indexOf(join(shims, "regular")) - 1, args.indexOf(join(shims, "regular")) + 2)).toEqual(["--ro-bind", join(shims, "regular"), join(shims, "regular")]);
  expect(args.filter(a => a === join(shims, "sub"))).toHaveLength(2);
  // Rebuilt before every other mount (checked above: it comes first), so a bind may land inside it.
  expect(bind).toBeGreaterThan(args.indexOf(join(shims, "regular")));
  // A folder the run does not see stays out of sight.
  expect(commandMounts(guarded, shims, () => false)).not.toContain("--symlink");
  // Without a multi-name program on PATH nothing is rebuilt.
  expect(commandMounts(guarded, elsewhere)).not.toContain("--symlink");
});

it.skipIf(process.platform === "win32")("aad 和 git 一样另挂一份到 /tmp/.omem-programs，由垫片在本轮自己起的显示上当场运行：挂程序本身，不挂工具管理器的垫片", () => {
  // shims/aad -> manager/multi (a tool manager's shim, earlier on PATH); installs/aad is the program it runs.
  const shims = join(root, "shims"), manager = join(root, "manager"), installs = join(root, "installs");
  for (const dir of [shims, manager, installs]) mkdirSync(dir, { recursive: true });
  const multi = join(manager, "multi"), program = join(installs, "aad");
  writeFileSync(multi, "\x7fELF fixture", { mode: 0o755 });
  writeFileSync(program, "\x7fELF fixture", { mode: 0o755 });
  writeFileSync(join(guarded, "aad"), "wrapper");
  symlinkSync(multi, join(shims, "aad"));
  const both = commandMounts(guarded, [shims, installs].join(":")).join(" ");
  expect(both).toContain(`--ro-bind ${program} /tmp/.omem-programs/aad`);
  // Its PATH paths still lead back to the gate.
  expect(both).toContain(`--ro-bind ${join(guarded, "..", "dispatch.mjs")} ${multi}`);
  expect(both).toContain(`--ro-bind ${join(guarded, "aad")} ${program}`);
  // Only the shim on PATH: that is what there is.
  expect(commandMounts(guarded, shims).join(" ")).toContain(`--ro-bind ${multi} /tmp/.omem-programs/aad`);
});


it.skipIf(process.platform === "win32")("版本管理器的转发程序换成它指向的真实命令，不挂载转发程序或管理器的整个数据目录", async () => {
  const data = join(root, "osdk"), shims = join(data, "shims"), prefix = join(data, "global/npm");
  const file = join(prefix, "lib/node_modules/sample-tool/bin.js"), bin = join(prefix, "bin/sample-tool");
  const shim = join(root, "manager/osdk-shim");
  for (const dir of [shims, dirname(file), dirname(bin), dirname(shim)]) mkdirSync(dir, { recursive: true });
  writeFileSync(shim, "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  writeFileSync(join(dirname(shim), "osdk"), `#!/bin/sh\n[ "$*" = "which sample-tool" ] && [ "$(pwd -P)" = "${realpathSync(home)}" ] && echo '${bin}'\n`, { mode: 0o755 });
  writeFileSync(file, "#!/usr/bin/env node\nconsole.log('ok')\n", { mode: 0o755 });
  symlinkSync(shim, join(shims, "sample-tool"));
  symlinkSync(file, bin);
  vi.stubEnv("PATH", shims);
  const profile = agentProfileSchema.parse({ id: "fixture", command: process.execPath, transport: "acp" });
  const scope = { profile, workspace: { ro: [], rw: [] } };
  const call = { command: "sample-tool", args: [], cwd: home };
  const plan = await executorMounts(app, "owner", scope, call, undefined, false, false);
  expect(plan.file).toBe(bin);
  expect(plan.ro).toContain(file);
  expect(plan.ro).toContain(join(prefix, "lib/node_modules"));
  expect(plan.ro).not.toContain(data);
  expect(plan.ro).not.toContain(shim);
  expect(plan.links).toContainEqual({ path: bin, target: file });
  // Preserve the administrator's PATH order even when a later old system install exists.
  const systemBin = join(root, "system");
  mkdirSync(systemBin);
  writeFileSync(join(systemBin, "sample-tool"), "#!/bin/sh\necho old\n", { mode: 0o755 });
  vi.stubEnv("PATH", [shims, systemBin].join(":"));
  expect((await executorMounts(app, "owner", scope, call, undefined, false, false)).file).toBe(bin);
  vi.stubEnv("PATH", shims);
  // A global launcher is not a grant to arbitrary files outside its install.
  rmSync(bin);
  symlinkSync(shim, bin);
  await expect(() => executorMounts(app, "owner", scope, call, undefined, false, false)).rejects.toThrow("宿主没有安装命令");
});

it.skipIf(process.platform === "win32")("装在某个 Python 环境里的命令：带上那一份环境，不带管理器的整个目录", async () => {
  const data = join(root, "sdk"), shims = join(data, "shims"), manager = join(root, "manager/osdk");
  const shim = join(dirname(manager), "osdk-shim");
  const current = join(data, "installs/python/current"), launcher = join(current, "bin/fixture-python-cli");
  for (const dir of [shims, dirname(manager), dirname(launcher)]) mkdirSync(dir, { recursive: true });
  writeFileSync(shim, "#!/bin/sh\nexit 127\n", { mode: 0o755 });
  writeFileSync(manager, `#!/bin/sh\n[ "$*" = "which fixture-python-cli" ] || exit 1\nprintf '%s\\n' '${launcher}'\n`, { mode: 0o755 });
  writeFileSync(join(current, "bin/python3"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(launcher, "#!/bin/sh\necho fixture\n", { mode: 0o755 });
  symlinkSync(shim, join(shims, "fixture-python-cli"));
  vi.stubEnv("PATH", shims);
  const profile = agentProfileSchema.parse({ id: "fixture", command: process.execPath, transport: "acp" });
  const scope = { profile, workspace: { ro: [], rw: [] } };
  const call = { command: "fixture-python-cli", args: [], cwd: home };
  const plan = await executorMounts(app, "owner", scope, call, undefined, false, false);
  expect(plan.file).toBe(launcher);
  expect(plan.ro).toContain(current);
  expect(plan.ro).not.toContain(data);
  expect(plan.ro).not.toContain(shim);
  expect(plan.env.PATH?.split(":")[0]).toBe(join(current, "bin"));
  // A direct PATH entry for the same launcher also mounts the active Python dependencies.
  vi.stubEnv("PATH", join(current, "bin"));
  const direct = await executorMounts(app, "owner", scope, call, undefined, false, false);
  expect(direct.ro).toContain(current);
  // A manager may never authorize an Agent-writable runtime root.
  await expect(() => executorMounts(app, "owner", { profile, workspace: { ro: [], rw: [current] } }, call, undefined, false, false)).rejects.toThrow();
});

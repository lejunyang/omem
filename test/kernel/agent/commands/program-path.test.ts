import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostProgram, inspectHostProgram, shimManager } from "../../../../src/kernel/agent/commands/program-path.ts";

// Every install here is made up in a temporary directory: what matters is the shape a manager leaves on PATH,
// not which manager it is.
describe.skipIf(process.platform === "win32")("命令在哪", () => {
  let root: string, home: string;
  const at = (...path: string[]) => join(root, ...path);
  const file = (path: string, text = "#!/bin/sh\n") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, 0o755);
    return path;
  };
  const link = (path: string, target: string) => { mkdirSync(dirname(path), { recursive: true }); symlinkSync(target, path); return path; };
  /** A manager that answers `which <name>`, and only from HOME. */
  const manager = (path: string, name: string, program: string) =>
    file(path, `#!/bin/sh\n[ "$1 $2" = "which ${name}" ] && [ "$(pwd -P)" = "${home}" ] && echo "${program}" || exit 1\n`);
  const path = (...dirs: string[]) => dirs.join(":");

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "omem-program-")));
    home = at("home");
    mkdirSync(home);
    vi.stubEnv("HOME", home);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("提示入口时不运行版本管理器、不推荐拦截垫片或工作区程序", () => {
    file(at("bin/guarded/tool"));
    file(at("work/tool"));
    const real = file(at("local/tool"));
    vi.stubEnv("PATH", path(at("bin/guarded") + "/", at("work"), at("local")));
    expect(inspectHostProgram("tool", [at("work")])).toBe(real);
    expect(hostProgram("tool", { writable: [at("work")] }).path).toBe(real);
    file(at("work/private"));
    link(at("local/private"), at("work/private"));
    expect(inspectHostProgram("private", [at("work")])).toBeUndefined();
    link(at("local/managed"), file(at("mgr/example-shim")));
    file(at("mgr/example"), `#!/bin/sh\necho called > "${at("called")}"\n`);
    expect(inspectHostProgram("managed", [])).toBeUndefined();
    expect(existsSync(at("called"))).toBe(false);
    expect(inspectHostProgram("missing", [])).toBeNull();
  });

  it("PATH 上就是程序本身或指向它的链接：直接用，谁装的都一样", () => {
    const real = file(at("pkgs/tool-1.2/bin/tool"));
    const linked = link(at("bin/tool"), real);
    expect(shimManager(linked)).toBeUndefined();
    expect(hostProgram("tool", { path: at("bin") })).toEqual({ path: linked, real, roots: [] });
    // python3 -> python3.12 is a link with another name, and still the program.
    link(at("bin/python3"), file(at("pkgs/py/bin/python3.12")));
    expect(shimManager(at("bin/python3"))).toBeUndefined();
  });

  it.each(["osdk-shim", "volta-shim", "aqua-proxy"])("链接到 %s：问它旁边的管理器", shim => {
    const name = shim.replace(/-.*/, "");
    const real = file(at("installs/a/tool"));
    manager(at("mgr", name), "tool", real);
    link(at("shims/tool"), file(at("mgr", shim)));
    expect(shimManager(at("shims/tool"))).toBe(at("mgr", name));
    expect(hostProgram("tool", { path: at("shims") })).toMatchObject({ path: real, real });
  });

  it("shims 目录里直接链接到管理器自己：问这个管理器", () => {
    const real = file(at("installs/node/22/bin/tool"));
    link(at("shims/tool"), manager(at("bin/mise"), "tool", real));
    expect(shimManager(at("shims/tool"))).toBe(at("bin/mise"));
    expect(hostProgram("tool", { path: at("shims") }).real).toBe(real);
  });

  it("shims 目录里的脚本用 exec 转给管理器：问脚本写的那个", () => {
    const real = file(at("installs/python/3.12/bin/tool"));
    const asdf = manager(at("opt/asdf"), "tool", real);
    file(at("shims/tool"), `#!/usr/bin/env bash\n# asdf-plugin: python 3.12\nexec ${asdf} exec "tool" "$@"\n`);
    expect(hostProgram("tool", { path: at("shims") }).real).toBe(real);
    // A script of its own that happens to sit in a folder of that name is a program.
    const own = file(at("shims/other"), "#!/bin/sh\necho hi\n");
    expect(hostProgram("other", { path: at("shims") }).path).toBe(own);
  });

  it("管理器说不出位置：接着找 PATH 后面的目录；都没有就说清是哪个管理器", () => {
    link(at("shims/tool"), file(at("mgr/osdk-shim")));
    file(at("mgr/osdk"), "#!/bin/sh\nexit 2\n");
    const real = file(at("local/tool"));
    expect(hostProgram("tool", { path: path(at("shims"), at("local")) }).path).toBe(real);
    expect(() => hostProgram("tool", { path: at("shims") })).toThrow(/宿主没有安装命令 tool：.*osdk which tool 没有给出程序位置/);
    expect(() => hostProgram("absent", { path: at("local") })).toThrow(/^宿主没有安装命令 absent$/);
    expect(() => hostProgram("../tool", { path: at("local") })).toThrow("需要命令名");
  });

  it("管理器答的又是转发程序、或在 Agent 可写的目录里：不用", () => {
    const shim = link(at("shims/tool"), file(at("mgr/osdk-shim")));
    manager(at("mgr/osdk"), "tool", shim);
    expect(() => hostProgram("tool", { path: at("shims") })).toThrow("宿主没有安装命令");
    link(at("shims/other"), at("mgr/osdk-shim"));
    manager(at("mgr/osdk"), "other", file(at("work/other")));
    expect(() => hostProgram("other", { path: at("shims"), writable: [at("work")] })).toThrow("宿主没有安装命令");
    // Nor does a directory the agent writes supply one by itself.
    expect(() => hostProgram("other", { path: at("work"), writable: [at("work")] })).toThrow("宿主没有安装命令");
  });

  it("带上它运行所需的那一份安装：npm 前缀连同自己的 Node", () => {
    const prefix = at("versions/node/v22"), script = file(join(prefix, "lib/node_modules/tool/cli.js"), "#!/usr/bin/env node\n");
    file(join(prefix, "bin/node"));
    link(join(prefix, "bin/tool"), script);
    expect(hostProgram("tool", { path: join(prefix, "bin") })).toEqual({ path: join(prefix, "bin/tool"), real: script, roots: [prefix] });
    // A folder the agent writes inside it: the prefix is not handed over.
    expect(hostProgram("tool", { path: join(prefix, "bin"), writable: [join(prefix, "work")] }).roots).toEqual([]);
  });

  it("虚拟环境里的命令：环境本身和它用的那份 Python", () => {
    const python = at("installs/python/3.12"), venv = at("tools/tool");
    link(join(venv, "bin/python"), file(join(python, "bin/python3.12")));
    link(join(python, "bin/python3"), join(python, "bin/python3.12"));
    link(at("bin/tool"), file(join(venv, "bin/tool"), `#!${join(venv, "bin/python")}\nfrom tool import main\n`));
    expect(hostProgram("tool", { path: at("bin") }).roots).toEqual([venv, python]);
  });

  it("HOME、~/.local 和数据目录不当成一份安装", () => {
    for (const dir of [home, join(home, ".local"), at("data")]) {
      file(join(dir, "bin/node"));
      file(join(dir, "bin/tool"), "#!/usr/bin/env node\n");
      expect(hostProgram("tool", { path: join(dir, "bin"), keepOut: [at("data/omem")] }).roots).toEqual([]);
    }
  });
});

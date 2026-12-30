import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { withPinnedBinds } from "../../../../src/kernel/agent/sandbox/bwrap-spawn.ts";
import { bwrapArgs } from "../../../../src/kernel/agent/sandbox/sandbox.ts";

// A member HOME reached through a symlink (for example /home/<name> -> /data/home/<name>).
describe.skipIf(process.platform !== "linux")("sandbox with a linked HOME", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omem-linked-home-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("出网沙箱的所有挂载目标和只读视图共用真实路径，保留程序看到的 HOME", ({ onTestFinished }) => {
    const home = join(root, "real"), alias = join(root, "alias");
    const data = join(home, ".omem"), secrets = join(data, "secrets");
    mkdirSync(secrets, { recursive: true });
    symlinkSync(home, alias);
    vi.stubEnv("HOME", alias);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const network = { socket: "/dev/null", secrets: join(alias, ".omem", "secrets") };
    const extra = join(alias, ".omem", "extra");
    const { args } = bwrapArgs({ hide: [data], ro: [], rw: [], links: [{ path: alias, target: home }],
      binds: [{ source: "/fixture", path: extra }], network, cwd: "/tmp", command: "/bin/true", args: [extra],
      dataView: { path: data, source(paths) {
        expect(paths.sort()).toEqual([join(data, "extra"), secrets]);
        return join(root, "view");
      } } });
    expect(args).toContain(join(root, "view"));
    expect(args.slice(0, args.indexOf("--"))).not.toContain(extra);
    expect(args.at(-1)).toBe(extra);
    expect(args).not.toContain(network.secrets);
    expect(args.join(" ")).toContain(`--symlink ${home} ${alias}`);
    expect(args.join(" ")).toContain(`--perms 0000 --tmpfs ${secrets}`);
  });

  it("masks logins by their real path, so pinned mounts start", () => {
    const real = join(root, "data", "home");
    mkdirSync(join(real, ".config", "gh"), { recursive: true });
    mkdirSync(join(real, ".config", "tool"), { recursive: true });
    writeFileSync(join(real, ".config", "gh", "hosts.yml"), "token: x\n");
    symlinkSync(join(root, "data"), join(root, "linked"));
    const linked = join(root, "linked", "home");

    const { args, pinned } = bwrapArgs({ hide: [], ro: [], rw: [real], cwd: real, command: "/bin/true", args: [],
      masked: [join(linked, ".config", "gh"), join(linked, ".config", "missing", "token")] });

    expect([...pinned].every(path => path.startsWith(real + "/"))).toBe(true);
    expect(pinned.has(join(real, ".config", "tool"))).toBe(true);
    expect(args.join(" ")).toContain(`--tmpfs ${join(real, ".config", "gh")}`);
    expect(args.join(" ")).not.toContain(linked);
    expect(() => withPinnedBinds(args, pinned, () => true)).not.toThrow();
  });
});

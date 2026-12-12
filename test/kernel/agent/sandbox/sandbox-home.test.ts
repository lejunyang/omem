import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { clearHomeLayer, homeLayers, homeStore, homeSubmounts, layersWork, overlaySupport } from "../../../../src/kernel/agent/sandbox/sandbox-home.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();

it("HOME 下的挂载点按相对路径列出（内核拒绝把带锁定子挂载的目录当 overlay 底层）", () => {
  const dir = mkdtempSync(join(tmpdir(), "mountinfo-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const info = join(dir, "mountinfo");
  writeFileSync(info, [
    "22 1 252:1 / / rw,relatime shared:1 - ext4 /dev/vda1 rw",
    `90 22 0:51 / ${home}/thinclient_drives rw,nosuid,nodev - fuse.xrdp-chansrv xrdp-chansrv rw`,
    `91 22 0:52 / ${home}/My\\040Drive rw - fuse.x x rw`,
    `92 22 0:53 / ${home}x/other rw - tmpfs t rw`,
    `93 22 0:54 / ${home} rw - tmpfs t rw`,
  ].join("\n"));
  try {
    expect(homeSubmounts(home, info)).toEqual(["thinclient_drives", "My Drive"]);
    expect(homeSubmounts(home, join(dir, "missing"))).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
it.skipIf(!support.ok)("HOME 没有身份层时，只读的工作目录有一层用完即丢的：后端自己的沙箱能在里面建挂载点，宿主目录不变 " + (support.reason ?? ""), async ctx => {
  const app = testApp();
  const home = mkdtempSync(join(tmpdir(), "work-layer-home-"));
  const cwd = join(home, "project");
  vi.stubEnv("HOME", home);
  try {
    ctx.skip(!layersWork(homeStore(app.home, home, "owner")), "这台机器不能挂载层");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "note"), "host");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    // A restricted run never gets the HOME layer, as when a mount point sits below HOME.
    const { box, note } = ownRun(app, profile, cwd, true, undefined, { userId: "owner", restricted: true });
    expect(box!.workLayer).toBe(realpathSync(cwd));
    expect(note).toContain("工作目录只读：本轮在里面写的东西不落盘");
    // Codex-based backends create both before each command: .git, and .codex for their own state.
    const child = launch("/bin/sh", ["-ec", "mkdir .git .codex; echo changed > note; cat note"], { cwd, ownSandbox: box });
    let out = "", err = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    expect((await once(child, "close"))[0], err).toBe(0);
    expect(out.trim()).toBe("changed");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect(existsSync(join(cwd, ".codex"))).toBe(false);
    expect(readFileSync(join(cwd, "note"), "utf8")).toBe("host");
    // A writable workspace is written for real: no layer.
    expect(ownRun(app, profile, cwd, false, undefined, { userId: "owner", restricted: true }).box!.workLayer).toBeUndefined();
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("HOME 有身份层时，只读的工作目录照样挂一层用完即丢的（工作目录在层上仍是只读绑定） " + (support.reason ?? ""), async ctx => {
  const app = testApp();
  const home = mkdtempSync(join(tmpdir(), "work-layer-overlay-"));
  const cwd = join(home, "project");
  vi.stubEnv("HOME", home);
  try {
    const capability = overlaySupport(homeStore(app.home, home, "owner"));
    ctx.skip(!capability.ok, capability.reason);
    mkdirSync(cwd);
    writeFileSync(join(cwd, "note"), "host");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    // A member's run on the owner's login: not restricted, so HOME gets its layer; the workspace is read-only.
    const { box } = ownRun(app, profile, cwd, true, undefined, { userId: "owner" });
    expect(box!.homeStore).toBeDefined();
    expect(box!.workLayer).toBe(realpathSync(cwd));
    const child = launch("/bin/sh", ["-ec", "mkdir .git .codex; echo changed > note; cat note"], { cwd, ownSandbox: box });
    let out = "", err = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    expect((await once(child, "close"))[0], err).toBe(0);
    expect(out.trim()).toBe("changed");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect(readFileSync(join(cwd, "note"), "utf8")).toBe("host");
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("并发 HOME 写入按结束顺序保留，删除保持生效，宿主程序保持原样 " + (support.reason ?? ""), async ctx => {
  const app = testApp();
  const home = mkdtempSync(join(tmpdir(), "overlay-home-"));
  const cwd = join(home, "project");
  vi.stubEnv("HOME", home);
  const store = homeStore(app.home, home, "owner");
  try {
    const capability = overlaySupport(store);
    ctx.skip(!capability.ok, capability.reason);
    mkdirSync(cwd);
    writeFileSync(join(home, "program"), "host");
    mkdirSync(join(home, "folder"));
    writeFileSync(join(home, "folder", "old"), "old");
    writeFileSync(join(home, ".netrc"), "fixture");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    const shell = (script: string, userId = "owner") => {
      const { box } = ownRun(app, profile, cwd, false, undefined, { userId });
      const child = launch("/bin/sh", ["-ec", script], { cwd, ownSandbox: box });
      let stderr = "";
      child.stderr.on("data", data => stderr += data);
      const done = once(child, "close").then(([code]) => expect(code, stderr).toBe(0));
      return { child, done };
    };
    const a = shell('cd "$HOME"; test ! -s .netrc; echo ready; read line; echo last > program; touch first');
    await once(a.child.stdout, "data");
    await shell('cd "$HOME"; echo earlier > program; touch second; unlink folder/old; rmdir folder; mkdir folder; echo new > folder/new').done;
    a.child.stdin.end("go\n");
    await a.done;
    expect(readFileSync(join(home, "program"), "utf8")).toBe("host");
    expect(existsSync(join(home, "first"))).toBe(false);
    await shell('cd "$HOME"; test "$(cat program)" = last; test -f first; test -f second; test ! -e folder/old; test -f folder/new').done;
    await shell('cd "$HOME"; test "$(cat program)" = host; test ! -e first', "member").done;
    const socket = createServer();
    await new Promise<void>(ok => socket.listen(join(home, "service.sock"), ok));
    try {
      app.config.security.egress.mode = "all-sandboxed";
      await shell('cd "$HOME"; test ! -S service.sock; test "$(cat program)" = last; echo cached > new-file').done;
    } finally { await new Promise<void>(ok => socket.close(() => ok())); }
    app.config.security.egress.mode = "strict-only";
    await shell('test -r "$HOME/new-file"').done;
    expect(homeLayers(store).find(row => row.identity === "owner")?.bytes).toBeGreaterThan(0);
    clearHomeLayer(store);
    await shell('cd "$HOME"; test "$(cat program)" = host; test -f folder/old; test ! -e second').done;
  } finally {
    vi.unstubAllEnvs(); app.db.close();
    rmSync(store.root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(app.home, { recursive: true, force: true });
  }
}, 30000);

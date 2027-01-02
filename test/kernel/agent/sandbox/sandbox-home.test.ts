import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ownRun } from "../../../../src/kernel/agent/run/own-run.ts";
import { clearHomeLayers, homeLayers, homeStore, homeSubmounts, layersWork, layerStore, openHomeLayer, overlaySupport, pruneHomeLayers } from "../../../../src/kernel/agent/sandbox/sandbox-home.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { bwrapArgs } from "../../../../src/kernel/agent/sandbox/mount-plan.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { openDataView } from "../../../../src/kernel/agent/sandbox/sandbox-view.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { forgetConversationFiles } from "../../../../src/kernel/agent/sandbox/sandbox-tmp.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { sha256 } from "../../../../src/core/util.ts";
import { testApp } from "../../../helpers.ts";

const support = sandboxSupport();
/** A turn of a chat: what it writes in HOME is there for the chat's next turn. */
const turn = async (app: Awaited<ReturnType<typeof testApp>>, userId = "owner", conversationId = "chat") =>
  (await createRun(app, { userId, title: "示例", kind: "ask", input: { conversationId } })).id;

it.skipIf(process.platform !== "linux")("HOME 的层按会话保留：空的不留，删会话、按人清空和过期清理各清各的，在用的不动也不写回", async () => {
  const app = await testApp(), home = realpathSync(mkdtempSync(join(tmpdir(), "layers-")));
  vi.stubEnv("HOME", home);
  const all = layerStore(app.home);
  const of = (...scope: string[]) => ({ ...all, identity: JSON.stringify(scope) });
  const open = (scope: string[], name: string) => {
    const layer = openHomeLayer(of(...scope), [], []);
    writeFileSync(join(layer.overlay.upper, name), name);
    return layer;
  };
  const sessions = async () => Object.fromEntries((await homeLayers(all)).map(l => [l.identity, l.sessions]));
  try {
    openHomeLayer(of("owner", "run", "quiet"), [], []).close();
    expect(readdirSync(all.root)).toEqual([]);
    for (const scope of [["owner", "thread", "chat"], ["owner", "thread", "other"], ["member", "thread", "chat"], ["member", "code", "chat"]]) open(scope, "kept").close();
    // From before it was kept by session: the person's id alone.
    const first = openHomeLayer({ ...all, identity: "owner" }, [], []);
    writeFileSync(join(first.overlay.upper, "old"), "old");
    first.close();
    expect(await sessions()).toEqual({ owner: 3, member: 2 });
    expect((await homeLayers(all)).every(l => l.bytes > 0)).toBe(true);
    const going = open(["owner", "thread", "chat"], "late");
    await forgetConversationFiles(app.home, "chat");
    expect(await sessions()).toEqual({ owner: 2, member: 1 });
    going.close();
    expect(await sessions()).toEqual({ owner: 2, member: 1 });
    await clearHomeLayers(all, { user: "member" });
    expect(await sessions()).toEqual({ owner: 2 });
    const week = new Date(Date.now() - 8 * 86400_000);
    utimesSync(join(all.root, sha256("owner"), "identity"), week, week);
    await pruneHomeLayers(all);
    expect(await sessions()).toEqual({ owner: 1 });
    const busy = open(["owner", "thread", "other"], "more");
    await pruneHomeLayers(all, 0, 0);
    busy.close();
    expect(await sessions()).toEqual({ owner: 1 });
    await pruneHomeLayers(all, 0);
    expect(readdirSync(all.root)).toEqual([]);
  } finally {
    vi.unstubAllEnvs(); app.db.close();
    for (const dir of [all.root, home, app.home]) rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "linux")("只读视图的路径检查或启动失败，保留原始错误，不留下挂载目录", () => {
  const data = mkdtempSync(join(tmpdir(), "view-test-"));
  const loop = join(data, "loop"), point = join(data, "view");
  symlinkSync("loop", loop);
  try {
    expect(() => openDataView({ data, socketsHidden: true }, [loop], undefined, point)).toThrow(expect.objectContaining({ code: "ELOOP" }));
    expect(existsSync(point)).toBe(false);
    expect(() => openDataView({ data: join(data, "missing"), socketsHidden: true }, [], undefined, point)).toThrow();
    expect(existsSync(point)).toBe(false);
  } finally { unlinkSync(loop); rmdirSync(data); }
});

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
it("分开挂的 HOME 层：各项按深度挂在 HOME 之后，隐藏的和计划自己挂的路径上不挂，只读绑定从给定的来源来", () => {
  const home = "/home/u";
  const layer = (path: string) => ({ path, sources: ["/store/real" + path], upper: "/store/u" + path, work: "/store/w" + path });
  const { args } = bwrapArgs({ cwd: "/", command: "/bin/true", args: [], minimalRoot: true, hide: [`${home}/.ssh`], ro: [], rw: [`${home}/work`],
    overlay: { home, sources: ["/store/skel"], upper: "/store/upper", work: "/store/work", parts: [
      layer(`${home}/.config`), { path: `${home}/drive`, bind: "/view/drive" }, layer(`${home}/.ssh`), layer(`${home}/.ssh/inner`), layer(`${home}/work`),
    ] } });
  const line = args.join(" ");
  expect(line).toContain(`--overlay-src /store/skel --overlay /store/upper /store/work ${home} `);
  expect(line).toContain(`--overlay-src /store/real${home}/.config --overlay /store/u${home}/.config /store/w${home}/.config ${home}/.config`);
  expect(line).toContain(`--ro-bind-try /view/drive ${home}/drive`);
  expect(line.indexOf(`--overlay /store/upper`)).toBeLessThan(line.indexOf(`${home}/.config`));
  for (const path of [".ssh", ".ssh/inner", "work"]) expect(line).not.toContain(`/store/u${home}/${path}`);
  expect(line).toContain(`--tmpfs ${home}/.ssh`);
  expect(line).toContain(`--bind ${home}/work ${home}/work`);
});

it.skipIf(!support.ok)("受限运行的 HOME 和只读工作目录各有一层用完即丢的：写得进，下一次和宿主上都看不到 " + (support.reason ?? ""), async ctx => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "work-layer-home-"));
  const cwd = join(home, "project");
  vi.stubEnv("HOME", home);
  try {
    ctx.skip(!layersWork(homeStore(app.home, home, "owner")), "这台机器不能挂载层");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "note"), "host");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    writeFileSync(join(home, ".netrc"), "fixture");
    const { box, note } = await ownRun(app, profile, cwd, true, undefined, { userId: "owner", restricted: true });
    expect(box!.workLayer).toBe(realpathSync(cwd));
    expect(box!.homeStore?.discard).toBe(true);
    expect(note).toContain("HOME 里写的东西本轮结束即丢");
    expect(note).toContain("工作目录只读：临时改动不写回原目录");
    // Codex-based backends create both before each command: .git, and .codex for their own state.
    const inside = async (script: string, own = box) => {
      const child = launch("/bin/sh", ["-ec", script], { cwd, ownSandbox: own });
      let out = "", err = "";
      child.stdout.on("data", d => out += d);
      child.stderr.on("data", d => err += d);
      expect((await once(child, "close"))[0], err).toBe(0);
      return out.trim();
    };
    mkdirSync(join(cwd, "prior"));
    expect(await inside("mkdir .git .codex; rmdir prior; mkdir prior; echo changed > note; cat note")).toBe("changed");
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect(existsSync(join(cwd, ".codex"))).toBe(false);
    // Programs keep caches and logs in HOME; what they write is gone with the run, and logins stay hidden.
    expect(await inside('mkdir -p "$HOME/.npm/_logs"; echo x > "$HOME/.npm/_logs/a"; cat "$HOME/.npm/_logs/a"; cat "$HOME/.netrc" 2>/dev/null || true')).toBe("x");
    expect(existsSync(join(home, ".npm"))).toBe(false);
    const again = (await ownRun(app, profile, cwd, true, undefined, { userId: "owner", restricted: true })).box;
    expect(await inside('test -e "$HOME/.npm" && echo kept || echo gone', again)).toBe("gone");
    // Nor does the owner's own run get it.
    const own = (await ownRun(app, profile, cwd, true, undefined, { userId: "owner" })).box;
    expect(await inside('test -e "$HOME/.npm" && echo kept || echo gone', own)).toBe("gone");
    expect(readFileSync(join(cwd, "note"), "utf8")).toBe("host");
    // A writable workspace is written for real: no layer.
    expect((await ownRun(app, profile, cwd, false, undefined, { userId: "owner", restricted: true })).box!.workLayer).toBeUndefined();
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("HOME 有会话的层时，只读的工作目录照样挂一层用完即丢的（工作目录在层上仍是只读绑定） " + (support.reason ?? ""), async ctx => {
  const app = await testApp();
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
    // A turn of a chat: not restricted, so HOME gets its layer; the workspace is read-only.
    const { box } = await ownRun(app, profile, cwd, true, await turn(app), { userId: "owner" });
    expect(box!.homeStore).toBeDefined();
    expect(box!.workLayer).toBe(realpathSync(cwd));
    const prior = join(cwd, "prior");
    mkdirSync(prior);
    writeFileSync(join(prior, "original"), "keep");
    const inside = async (script: string) => {
      const child = launch("/bin/sh", ["-ec", script], { cwd, ownSandbox: box });
      let out = "", err = "";
      child.stdout.on("data", d => out += d);
      child.stderr.on("data", d => err += d);
      expect((await once(child, "close"))[0], err).toBe(0);
      return out.trim();
    };
    expect(await inside('mkdir .git .codex; echo changed > note; cat note; rm prior/original; rmdir prior; mkdir prior; echo local > prior/copy; echo kept > "$HOME/cache"')).toBe("changed");
    expect(await inside('test ! -e prior/copy; test ! -e .git; cat "$HOME/cache" prior/original')).toBe("kept\nkeep");
    expect(existsSync(join(home, "cache"))).toBe(false);
    expect(readFileSync(join(prior, "original"), "utf8")).toBe("keep");
    expect(existsSync(join(prior, "copy"))).toBe(false);
    expect(existsSync(join(cwd, ".git"))).toBe(false);
    expect(readFileSync(join(cwd, "note"), "utf8")).toBe("host");
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("并发 HOME 写入按结束顺序保留，删除保持生效，宿主程序保持原样 " + (support.reason ?? ""), async ctx => {
  const app = await testApp();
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
    const shell = async (script: string, userId = "owner", chat: string | null = "chat") => {
      const { box } = await ownRun(app, profile, cwd, false, chat && await turn(app, userId, chat), { userId });
      const child = launch("/bin/sh", ["-ec", script], { cwd, ownSandbox: box });
      let stderr = "";
      child.stderr.on("data", data => stderr += data);
      const done = once(child, "close").then(([code]) => expect(code, stderr).toBe(0));
      return { child, done };
    };
    const a = await shell('cd "$HOME"; test ! -s .netrc; echo ready; read line; echo last > program; touch first');
    await once(a.child.stdout, "data");
    await (await shell('cd "$HOME"; echo earlier > program; touch second; unlink folder/old; rmdir folder; mkdir folder; echo new > folder/new')).done;
    a.child.stdin.end("go\n");
    await a.done;
    expect(readFileSync(join(home, "program"), "utf8")).toBe("host");
    expect(existsSync(join(home, "first"))).toBe(false);
    await (await shell('cd "$HOME"; test "$(cat program)" = last; test -f first; test -f second; test ! -e folder/old; test -f folder/new')).done;
    await (await shell('cd "$HOME"; test "$(cat program)" = host; test ! -e first', "member")).done;
    // Another chat of the same person starts from the real HOME, and a call that is no run leaves nothing.
    await (await shell('cd "$HOME"; test "$(cat program)" = host; test ! -e first; echo other > program', "owner", "other")).done;
    await (await shell('cd "$HOME"; test "$(cat program)" = host; echo x > program', "owner", null)).done;
    const socket = createServer();
    await new Promise<void>(ok => socket.listen(join(home, "service.sock"), ok));
    try {
      app.config.security.egress.mode = "all-sandboxed";
      await (await shell('cd "$HOME"; test ! -S service.sock; test "$(cat program)" = last; echo cached > new-file')).done;
    } finally { await new Promise<void>(ok => socket.close(() => ok())); }
    app.config.security.egress.mode = "strict-only";
    await (await shell('test -r "$HOME/new-file"')).done;
    expect(await homeLayers(store)).toEqual([{ identity: "owner", sessions: 2, bytes: expect.any(Number) }]);
    await clearHomeLayers(store, { user: "owner" });
    await (await shell('cd "$HOME"; test "$(cat program)" = host; test -f folder/old; test ! -e second')).done;
  } finally {
    vi.unstubAllEnvs(); app.db.close();
    rmSync(store.root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(app.home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!support.ok || !existsSync("/dev/fuse"))("HOME 下有挂载点时会话的层分开挂：挂载点只读，其余照样写进同一会话的层，旧版本照用 " + (support.reason ?? ""), async ctx => {
  const app = await testApp();
  const root = mkdtempSync(join(tmpdir(), "split-home-"));
  const home = join(root, "home"), cwd = join(home, "project"), remote = join(root, "remote");
  vi.stubEnv("HOME", home);
  const store = homeStore(app.home, home, "owner");
  const views: ReturnType<typeof openDataView>[] = [];
  try {
    const capability = overlaySupport(store);
    ctx.skip(!capability.ok, capability.reason);
    for (const dir of [cwd, remote, join(home, ".config", "osdk"), join(home, ".cache", "deep"), join(home, ".private")]) mkdirSync(dir, { recursive: true });
    chmodSync(join(home, ".private"), 0o700);
    writeFileSync(join(remote, "remote"), "drive");
    writeFileSync(join(home, ".bashrc"), "host\n");
    writeFileSync(join(home, "big"), Buffer.alloc(2 << 20));
    writeFileSync(join(home, ".netrc"), "fixture");
    writeFileSync(join(home, ".cache", "deep", "kept"), "host");
    symlinkSync(".config", join(home, "link"));
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    const shell = async (script: string) => {
      const { box, note } = await ownRun(app, profile, cwd, false, await turn(app), { userId: "owner" });
      const notes: string[] = [];
      box!.onSandboxStatus = text => notes.push(text);
      const child = launch("/bin/sh", ["-ec", script], { cwd, ownSandbox: box });
      let out = "", err = "";
      child.stdout.on("data", d => out += d);
      child.stderr.on("data", d => err += d);
      expect((await once(child, "close"))[0], err + notes.join("\n")).toBe(0);
      expect(notes).toEqual([]);
      return { out, note: note! };
    };
    // A layer saved while nothing was mounted below HOME (the whole-HOME form).
    await shell('cd "$HOME"; echo old > .config/old; mkdir -p .cache/deep/portal; rm .cache/deep/kept');
    // A drive folder and a mount deeper down, both FUSE.
    views.push(openDataView({ data: remote, socketsHidden: true }, [], undefined, join(home, "drive")));
    views.push(openDataView({ data: remote, socketsHidden: true }, [], undefined, join(home, ".cache", "deep", "portal")));
    expect(homeSubmounts(home).sort()).toEqual([".cache/deep/portal", "drive"]);
    for (const name of ["ABC123", "state-12345678", "other-12345678", "notes"]) mkdirSync(join(home, ".omem-conformance-" + name));
    const first = await shell(`cd "$HOME"
      test ! -e .omem-conformance-ABC123; test ! -e .omem-conformance-state-12345678
      test ! -e .omem-conformance-other-12345678; test -d .omem-conformance-notes
      test "$(cat .config/old)" = old; test ! -e .cache/deep/kept
      echo x > .config/osdk/x; echo x > .cache/x; mkdir .npm; echo x > .npm/x; echo more >> .bashrc; echo x > link/through
      test "$(stat -c %a .private)" = 700; test ! -s .netrc; test "$(cat drive/remote)" = drive; test "$(cat .cache/deep/portal/remote)" = drive
      if touch drive/new 2>/dev/null; then exit 3; fi
      if echo x >> big 2>/dev/null; then exit 4; fi
      echo x > .cache/deep/new`);
    expect(first.note).toContain("HOME 下有挂载点（~/.cache/deep/portal、~/drive），挂载点保持只读；所在目录（~、~/.cache、~/.cache/deep）逐项分层");
    for (const path of [".config/osdk/x", ".cache/x", ".npm", ".config/old", ".config/through", ".cache/deep/new"]) expect(existsSync(join(home, path)), path).toBe(false);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe("host\n");
    expect(existsSync(join(home, ".cache", "deep", "kept"))).toBe(true);
    // The next turn of the same chat, still split.
    await shell(`cd "$HOME"; test -f .config/osdk/x; test -f .cache/x; test -f .npm/x; test -f .config/through; test -f .cache/deep/new
      test "$(cat .bashrc)" = "$(printf 'host\\nmore')"; test ! -e .cache/deep/kept`);
    // Behind the egress proxy HOME's sockets stay out of the split layer too.
    const socket = createServer();
    await new Promise<void>(ok => socket.listen(join(home, "service.sock"), ok));
    try {
      await shell('test -S "$HOME/service.sock"');
      app.config.security.egress.mode = "all-sandboxed";
      await shell('cd "$HOME"; test ! -e service.sock; test -f .npm/x; test "$(cat drive/remote)" = drive; echo y > .cache/y');
    } finally { app.config.security.egress.mode = "strict-only"; await new Promise<void>(ok => socket.close(() => ok())); }
    expect(existsSync(join(home, ".cache", "y"))).toBe(false);
    // Simulate early auto_unmount. One directory is still ours and one has a new view at the old path.
    const [drive, portal] = views;
    for (const view of views) expect(spawnSync("/bin/fusermount", ["-uz", view.dir]).status).toBe(0);
    drive.close();
    expect(existsSync(drive.dir)).toBe(false);
    rmdirSync(portal.dir);
    views.push(openDataView({ data: remote, socketsHidden: true }, [], undefined, portal.dir));
    portal.close();
    portal.close();
    expect(readFileSync(join(portal.dir, "remote"), "utf8")).toBe("drive");
    // The mounts go away: the whole-HOME form reads the same layer.
    for (const view of views.splice(0)) view.close();
    expect(homeSubmounts(home)).toEqual([]);
    const whole = await shell(`cd "$HOME"; test -f .config/osdk/x; test -f .npm/x; test -f .cache/deep/new; test ! -e .cache/deep/kept
      test "$(cat .bashrc)" = "$(printf 'host\\nmore')"; test "$(stat -c %a .private)" = 700; test -f .cache/y`);
    expect(whole.note).not.toContain("挂载点");
  } finally {
    for (const view of views) view.close();
    vi.unstubAllEnvs(); app.db.close();
    rmSync(store.root, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(app.home, { recursive: true, force: true });
  }
}, 60000);

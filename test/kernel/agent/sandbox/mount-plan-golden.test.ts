import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { ownMounts, ownSandboxEnv } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { bwrapArgs, omemInstallDir, sandboxCommand, setSandboxSupportForTests, type SandboxPlan, type WorkspaceMounts } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { executorMounts, EXECUTOR_SCRATCH, type CommandSandbox } from "../../../../src/kernel/agent/commands/command-executor.ts";
import { credentialMaskPlan, environmentLoginPaths } from "../../../../src/kernel/agent/sandbox/mount-plan.ts";

vi.hoisted(() => vi.resetModules());

// bwrapArgs orders mounts by path depth, so where omem and Node are installed would move entries in the
// snapshot. Both are pinned to invented paths of a fixed depth inside the fake filesystem below.
const fixture = vi.hoisted(() => ({ install: "/mount-fixture/opt/a/b/c/install/omem", node: "/mount-fixture/opt/a/b/c/runtime/node/bin/node",
  store: "/var/tmp/omem-home-" + process.getuid?.(), mode: 0o700, created: false }));
vi.mock("node:url", async importOriginal => {
  const url = await importOriginal<typeof import("node:url")>();
  const agents = url.fileURLToPath(new URL("../../../../src/kernel/agent/", import.meta.url));
  return { ...url, fileURLToPath: (...a: Parameters<typeof url.fileURLToPath>) => {
    const p = url.fileURLToPath(...a);
    return p.startsWith(agents) ? fixture.install + "/src/kernel/agent/" + p.slice(agents.length) : p;
  } };
});

// Only the invented filesystem is replaced. Runtime/install paths are normalized in the snapshot;
// no account, login or directory from the machine is recorded or used as a fixture.
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const fake = (p: unknown) => String(p).startsWith("/mount-fixture") || String(p).startsWith(fixture.store);
  return { ...fs,
    existsSync: (p: Parameters<typeof fs.existsSync>[0]) => fake(p)
      ? !(String(p).startsWith(fixture.install + "/") && String(p).endsWith("/package.json") && String(p) !== fixture.install + "/package.json") : fs.existsSync(p),
    realpathSync: (p: Parameters<typeof fs.realpathSync>[0]) => p === "/mount-fixture/alias" && fixture.created ? fixture.store : fake(p) ? String(p) : fs.realpathSync(p),
    lstatSync: (p: Parameters<typeof fs.lstatSync>[0], o: Parameters<typeof fs.lstatSync>[1]) => p === fixture.store
      ? { uid: process.getuid?.(), mode: fixture.mode, isDirectory: () => true } : fs.lstatSync(p, o),
    mkdirSync: (p: Parameters<typeof fs.mkdirSync>[0], o: Parameters<typeof fs.mkdirSync>[1]) => {
      if (p === fixture.store) fixture.created = true;
      if (!fake(p)) return fs.mkdirSync(p, o);
    },
    accessSync: (p: Parameters<typeof fs.accessSync>[0], m: number) => fake(p) ? undefined : fs.accessSync(p, m),
    statSync: (p: Parameters<typeof fs.statSync>[0], o: Parameters<typeof fs.statSync>[1]) => fake(p)
      ? { isFile: () => /(?:acme|\.netrc)$/.test(String(p)), isDirectory: () => !/(?:acme|\.netrc)$/.test(String(p)) }
      : fs.statSync(p, o),
    readdirSync: (p: Parameters<typeof fs.readdirSync>[0]) => fake(p) ? [] : fs.readdirSync(p),
    opendirSync: (p: Parameters<typeof fs.opendirSync>[0]) => fake(p) ? { readSync: () => null, closeSync: () => {} } : fs.opendirSync(p),
  };
});

it("借用登录的一次性空工作区不继承运行目录、产物目录或授权", async () => {
  const box = { home, data, state: [], writable: [], hidden: [], runtime: [], secretEnv: [], readOnly: false, runDir, artifactDir,
    grantRo: [join(root, "reference")], grantRw: [join(root, "output")] };
  const plan = ownMounts(box, work, undefined, artifactDir);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh", env: { OMEM_RUN_DIR: runDir, OMEM_ARTIFACTS: artifactDir } });
  const mounts = await executorMounts({ home: data } as App, "owner", { profile, own: { ...box, plan }, workspace: { ro: [], rw: [] } },
    { command: "acme", args: [], cwd: EXECUTOR_SCRATCH }, undefined, false, false);
  expect(mounts.env.OMEM_RUN_DIR).toBeUndefined();
  expect(mounts.env.OMEM_ARTIFACTS).toBeUndefined();
  for (const dir of [runDir, artifactDir, ...box.grantRo, ...box.grantRw]) expect([...mounts.ro, ...mounts.rw]).not.toContain(dir);
});

it("登录清单合并保留 hidden 优先级，执行器只排除本命令的获准登录", () => {
  const ssh = join(home, ".ssh"), acme = join(home, ".acme"), other = join(home, ".other"), hidden = join(home, "private");
  expect(credentialMaskPlan({ login: [ssh, acme], declared: [acme, other], unique: true })).toEqual([ssh, acme, other]);
  expect(credentialMaskPlan({ hidden: [hidden], state: [acme, other], granted: [acme, hidden], roots: [home] })).toEqual([hidden, other]);
  expect(environmentLoginPaths({ KUBECONFIG: "/config/a:/config/b", GH_CONFIG_DIR: "/config/gh", SSH_AUTH_SOCK: "/dev/socket" })).toEqual(["/config/gh", "/config/a", "/config/b"]);
});

const root = "/mount-fixture", home = join(root, "home"), data = join(root, "data"), work = join(root, "work");
const gate = join(data, "bin/sandbox/bin/guarded");
const runDir = join(data, "runs/round/scratch"), artifactDir = join(data, "artifacts/inbox/round");
const network = { socket: join(root, "proxy.sock"), bundle: join(root, "ca.pem"), callbackPort: 1234 };
const stable = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, v) => typeof v === "string"
  ? v.replaceAll(omemInstallDir(), "<omem-install>").replaceAll(process.execPath, "<node>")
    .replaceAll(dirname(dirname(process.execPath)), "<node-runtime>").replace(/\/var\/tmp\/omem-home-\d+/g, "<home-store>") : v));

beforeEach(() => {
  vi.stubEnv("HOME", home); vi.stubEnv("PATH", join(root, "bin")); vi.stubEnv("LANG", "C");
  vi.stubEnv("SSH_AUTH_SOCK", ""); vi.stubEnv("XDG_RUNTIME_DIR", "");
  setSandboxSupportForTests({ ok: true, bwrap: "/fixture-bwrap" });
  Object.defineProperty(process, "execPath", { value: fixture.node, configurable: true, writable: true });
});
const realExecPath = process.execPath;
afterEach(() => {
  fixture.mode = 0o700;
  fixture.created = false;
  vi.unstubAllEnvs(); setSandboxSupportForTests(undefined);
  Object.defineProperty(process, "execPath", { value: realExecPath, configurable: true, writable: true });
});

it.runIf(process.platform === "linux")("挂载外置身份层的父目录时只遮身份层，指针和别名不能另开入口", () => {
  const store = fixture.store, sub = join(store, "identity", "workspace-upper"), other = store + "-example";
  const args = (overrides: Partial<SandboxPlan>) => bwrapArgs({ cwd: work, command: "/bin/true", args: [], hide: [], ro: [], rw: [], ...overrides }).args;
  // On the first run this link only starts resolving when the mask's mount point is created.
  expect(() => args({ minimalRoot: true, ro: ["/var/tmp"], pointers: [{ source: join(root, "alias"), path: work }] })).toThrow(/身份层/);
  for (const mode of [{}, { minimalRoot: true }, { network }]) {
    const mounts = args({ ...mode, ro: ["/var/tmp"], rw: [other] });
    expect(mounts.join(" ")).toContain("--ro-bind-try /var/tmp /var/tmp");
    expect(mounts.join(" ")).toContain("--tmpfs " + store + " ");
    expect(mounts.join(" ")).toContain("--bind " + other + " " + other);
    for (const path of [store, sub, join(root, "alias")]) {
      expect(() => args({ ...mode, ro: [path] })).toThrow(/身份层/);
      expect(() => args({ ...mode, rw: ["/var/tmp", path] })).toThrow(/身份层/);
    }
    for (const source of [sub, "/var/tmp"]) {
      const alias = [{ source, path: join(work, "alias") }];
      for (const extra of [{ pointers: alias }, { binds: alias }, { installView: alias }, { privateTmp: source }])
        expect(() => args({ ...mode, ...extra })).toThrow(/身份层/);
    }
    expect(() => args({ ...mode, pointers: [{ source: other, path: sub }] })).toThrow(/身份层/);
    for (const source of [sub, join(root, "alias")])
      expect(() => args({ ...mode, commandMounts: [["--ro-bind", source, work]] })).toThrow(/身份层/);
  }
  // An unsafe private mount point must not turn into a writable bind over the fallback mask.
  fixture.mode = 0o755;
  expect(() => args({ minimalRoot: true, rw: ["/var/tmp"] })).toThrow(/身份层/);
  expect(args({ minimalRoot: true, rw: [other] })).not.toContain(store);
});

it.each(["rw", "ro", "proxy", "grants", "state"])("三种计划的参数与环境：%s", async scenario => {
  const ro = scenario === "ro";
  const grants = scenario === "grants" ? { ro: [join(root, "reference")], rw: [join(root, "output")] } : { ro: [], rw: [] };
  const workspace: WorkspaceMounts = { ro: ro ? [work] : [], rw: ro ? [] : [work], privateTmp: join(data, "sandbox/tmp/round/files") };
  const runEnv = { PATH: gate + ":" + join(root, "bin"), OMEM_COMMAND_GATE: gate, OMEM_RUN_DIR: runDir, OMEM_ARTIFACTS: artifactDir, OMEM_TOKEN: "round-token" };
  const box = { home, data, state: [join(home, ".backend")], stateFiles: [], writable: [], hidden: [join(home, "private")],
    masked: [join(home, ".ssh"), join(home, ".netrc"), join(home, ".config/gh"), ...(scenario === "state" ? [join(home, ".acme")] : [])],
    runtime: [join(data, "bin")], secretEnv: [], readOnly: ro, runDir, artifactDir,
    grantRo: grants.ro, grantRw: grants.rw, isolatedNetwork: scenario === "proxy", network: scenario === "proxy" ? network : undefined };
  const plan = ownMounts(box, work, workspace, artifactDir);
  const own = { args: bwrapArgs({ ...plan, privateTmp: workspace.privateTmp, network: box.network, cwd: work, command: "/bin/sh", args: ["-c", "true"] }).args,
    env: ownSandboxEnv({ HOME: home, PATH: "/usr/bin", LANG: "C", GH_TOKEN: "host-secret" }, runEnv, []) };
  const memberWorkspace = { ...workspace, ro: [...workspace.ro, ...grants.ro], rw: [...workspace.rw, ...grants.rw] };
  const account = { userId: "member", backend: "fixture", home: join(data, "accounts/member"), env: { BACKEND_HOME: join(data, "accounts/member/.backend") },
    hide: [data], ro: [join(data, "bin")], masked: [join(data, "accounts/member/.ssh"), ...(scenario === "state" ? [join(data, "accounts/member/.acme")] : [])], network: box.network };
  const member = sandboxCommand({ file: "/bin/sh", prefix: [] }, ["-c", "true"], runEnv, work, account, memberWorkspace, { LANG: "C", GH_TOKEN: "host-secret" });
  const app = { home: data, runsDir: join(data, "runs") } as App;
  const scope: CommandSandbox = { profile: agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" }), own: { ...box, plan }, workspace: plan.work };
  scope.workspace.privateTmp = workspace.privateTmp;
  const command = { name: "acme", state: scenario === "state" ? [".acme"] : [], stateFiles: [], install: [] };
  const mounts = await executorMounts(app, "owner", scope, { command: "acme", args: [], cwd: work }, command, false, false);
  const executor = { args: bwrapArgs({ ...scope.workspace, links: mounts.links, minimalRoot: true, network: box.network, ro: mounts.ro, rw: mounts.rw,
    privateDirs: [mounts.home], hide: [data, EXECUTOR_SCRATCH], masked: mounts.masked, cwd: work, command: mounts.file, args: [] }).args, env: mounts.env };
  expect(stable({ own, member: { args: member.args, env: member.env }, executor })).toMatchSnapshot();
});

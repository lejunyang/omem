import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentProfileSchema, keyedProfiles } from "../../../../src/core/config.ts";
import { prepareRun, mcpBridge } from "../../../../src/kernel/agent/run/runner.ts";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { bwrapArgs, sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { ownRun, sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { ownMounts } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { resolveCommand } from "../../../../src/kernel/agent/host/spawn.ts";

const support = sandboxSupport();
for (const real of [false, true]) {
  it.skipIf(process.platform !== "linux" || real && !support.ok).each(["claude", "claude-cli", "codex", "codex-cli"])(
    `API 档案 %s 首启 · ${real ? "bubblewrap 写入 " + (support.reason ?? "") : "挂载参数"}`, async backend => {
      const app = await testApp();
      const home = mkdtempSync(join(tmpdir(), "own-login-"));
      const claude = backend.startsWith("claude");
      const variable = claude ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
      const state = join(home, "profile-state");
      vi.stubEnv("HOME", home);
      vi.stubEnv(variable, state);
      if (!real) setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
      try {
        app.config.agents.ownSandbox.mode = "require";
        app.config.ai.providers = [
          { id: "fixture", name: "", kind: claude ? "anthropic" : "openai", backends: claude ? ["claude", "claude-cli"] : ["codex", "codex-cli"] },
        ];
        const profile = keyedProfiles(app.config).find(p => p.id === backend + "@fixture")!;
        expect(profile).toMatchObject({ source: "key:fixture", keyRef: "fixture" });
        profile.command = "/bin/sh";
        const cwd = join(app.home, "workspaces", "fixture");
        mkdirSync(cwd, { recursive: true });
        const status = await sandboxStatus(app);
        const base = status.backends.find(p => p.id === backend)!;
        expect(status.backends.find(p => p.id === profile.id)?.state).toEqual(base.state);
        const box = (await ownRun(app, profile, cwd, false)).box!;
        expect(box.plan.rw).toContain(state);
        expect(existsSync(state)).toBe(false);
        const child = launch(profile.command, ["-ec", 'echo written > "$1/session"', "sh", state], { cwd, ownSandbox: box });
        let output = "";
        for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => output += chunk);
        expect((await once(child, "close"))[0], output).toBe(0);
        expect(statSync(state).mode & 0o777).toBe(0o700);
        if (real) expect(readFileSync(join(state, "session"), "utf8")).toBe("written\n");
        else expect(output).toContain(`--bind ${state} ${state}`);
        if (claude) {
          const file = join(home, ".claude.json");
          expect(existsSync(file)).toBe(false);
          writeFileSync(file, "{}");
          expect((await ownRun(app, profile, cwd, false)).box!.plan.rw).toContain(file);
        }
      } finally {
        vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); app.db.close();
        rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
      }
    });
}

it.skipIf(!support.ok)("本人沙箱中的工作区、快照、命令垫片和 MCP " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const root = mkdtempSync(join(tmpdir(), "own-mounts-"));
  const work = join(root, "work"), extra = join(root, "extra"), home = join(root, "home");
  const snapshot = join(app.runsDir, "sample", "snap");
  for (const dir of [work, extra, home, snapshot, join(app.home, "secrets")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(app.home, "secrets", "sample"), "private");
  app.config.agents.ownSandbox = { mode: "require", writable: [extra], hidden: [] };
  app.config.security.operationRules = [{ id: "blocked", enabled: true, revision: 1, action: "deny", match: { kind: "command", executable: "acme" } }];
  app.config.agents.fullAccess = "sandboxed";
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "peer-gate", FAKE_LEGACY: "1" } });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: null, profile, cwd: work });
  const box = prep.isolation.box!;
  box.state = [join(root, "cache")];
  box.runDir = join(app.runsDir, "sample", "scratch");
  box.runtime.push(home); // Restore the fixture HOME read-only under the private /tmp.
  box.snapshot = snapshot;
  const env = { ...prep.mcp.env, HOME: home };
  const exec = async (script: string, cwd = work, readOnly = false) => {
    const config = { ...box, readOnly };
    const plan = ownMounts(config, cwd, readOnly ? { ro: [work], rw: [] } : undefined, undefined, resolveCommand("/bin/sh"));
    const child = launch("/bin/sh", ["-ec", script], { cwd, env, ownSandbox: { ...config, plan } });
    let output = "";
    child.stderr.on("data", b => output += b); child.stdout.on("data", b => output += b);
    const [code] = await once(child, "close");
    expect(code, output).toBe(0);
    return output;
  };
  try {
    await exec(`touch created "${extra}/allowed"; touch "$OMEM_RUN_DIR/created"; test -d "$HOME"; ! touch "$HOME/elsewhere" || exit 1
      test ! -e "${app.home}/secrets/sample"; test ! -e "${app.home}/omem.db"
      omem tool help search
      curl -fsS -H "authorization: Bearer $OMEM_TOKEN" -H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' "$OMEM_URL/mcp" | grep -q '"tools"'
      acme && exit 1; test "$?" = 126`);
    expect(existsSync(join(work, "created"))).toBe(true);
    await exec(`! touch "${work}/forbidden" || exit 2; node -e "require('fs').writeFileSync('tested','ok')"`, snapshot, true);
    expect(existsSync(join(snapshot, "tested"))).toBe(true);
    const status: string[] = [];
    box.plan = ownMounts(box, work, undefined, undefined, resolveCommand(profile.command));
    const handle = await openAcp(profile, { cwd: work, ownSandbox: box, fullAccess: prep.fullAccess, mcp: prep.mcp, acpWritable: prep.acpWritable }, e => {
      if (e.type === "status") status.push(e.text);
    });
    try {
      const response = await handle.prompt("check", () => {});
      expect(status.join(" ")).toContain("完全访问：yolo（后端自己的审批已关闭");
      expect(JSON.parse(response.text).status).toBe(126);
    } finally { handle.close(); }
    const reviewer = await prepareRun(app, { actor: { role: "reviewer" }, reviewCheck: true, profile, cwd: work, spaceId: "personal", runId: null });
    const review = await openAcp({ ...profile, env: { ...profile.env, FAKE_MODE: "permission" } },
      { cwd: work, ownSandbox: { ...box, readOnly: true, plan: ownMounts({ ...box, readOnly: true }, work) }, fullAccess: reviewer.fullAccess, acpWritable: reviewer.acpWritable });
    try {
      for (const kind of ["edit", "delete", "move"]) {
        const result = await review.prompt(JSON.stringify({ toolCall: { toolCallId: "call", kind, title: kind },
          options: [{ kind: "allow_once", name: "yes", optionId: "yes" }, { kind: "reject_once", name: "no", optionId: "no" }] }), () => {});
        expect(JSON.parse(result.text).optionId).toBe("no");
      }
    } finally { review.close(); await revokeToolToken(reviewer.token); }
    const bridge = mcpBridge();
    const child = launch(bridge.command, bridge.args, { cwd: work, env, ownSandbox: box });
    const result = once(child.stdout, "data");
    const closed = once(child, "close");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    try { expect(String(await Promise.race([result, closed]))).toContain('"tools"'); }
    finally { child.stdin.end(); await closed; }
  } finally {
    await revokeToolToken(prep.token);
    await server.close();
    app.db.close();
    rmSync(root, { recursive: true, force: true });
    // The sandbox can leave read-only directories in app.home. The suite teardown handles those.
  }
}, 30000);

it.skipIf(!support.ok)("用户运行目录换成本轮私有的：外面的套接字看不到，自己起的桌面能建 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "fixture-home-"));
  const runtime = mkdtempSync(join(tmpdir(), "fixture-runtime-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_RUNTIME_DIR", runtime);
  const app = await testApp();
  const { createServer } = await import("node:net");
  const keyring = createServer().listen(join(runtime, "keyring"));
  await once(keyring, "listening");
  try {
    app.config.agents.ownSandbox = { mode: "require", writable: [], hidden: [] };
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    const cwd = join(home, "project");
    mkdirSync(cwd);
    const box = (await ownRun(app, profile, cwd, false)).box!;
    expect(bwrapArgs({ ...box.plan, cwd, command: "/bin/sh", args: [] }).args.join(" ")).toContain(`--perms 0700 --tmpfs ${runtime}`);
    const child = launch("/bin/sh", ["-ec", 'test ! -e "$XDG_RUNTIME_DIR/keyring"; mkdir "$XDG_RUNTIME_DIR/at-spi"; test "$(stat -c %a "$XDG_RUNTIME_DIR")" = 700'],
      { cwd, ownSandbox: box });
    let errors = "";
    child.stderr.on("data", chunk => errors += chunk);
    expect((await once(child, "close"))[0], errors).toBe(0);
    expect(existsSync(join(runtime, "at-spi"))).toBe(false);
  } finally {
    keyring.close(); vi.unstubAllEnvs(); app.db.close();
    rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); rmSync(runtime, { recursive: true, force: true });
  }
});

it.skipIf(!support.ok)("默认登录文件和插件状态不会随工作区挂回 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "fixture-home-"));
  vi.stubEnv("HOME", home);
  const app = await testApp();
  const { registerCredential } = await import("../../../../src/kernel/agent/credentials/credential-registry.ts");
  const unregister = await registerCredential("fixture", { id: "login", name: "示例", login: async () => ({ user: "example" }),
    provides: { commands: [{ name: "sample", state: [".cache/sample"] }] } });
  try {
    const cwd = join(home, "project");
    mkdirSync(cwd);
    mkdirSync(join(home, ".ssh"));
    mkdirSync(join(home, ".cache/sample"), { recursive: true });
    writeFileSync(join(home, ".ssh/example"), "fixture");
    writeFileSync(join(home, ".git-credentials"), "fixture");
    writeFileSync(join(home, ".cache/sample/login"), "fixture");
    app.config.agents.ownSandbox = { mode: "prefer", writable: [], hidden: [], excludeKinds: ["fixture"] };
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    expect((await ownRun(app, profile, cwd, false, null, { kind: "fixture" })).box).toBeUndefined();
    const box = (await ownRun(app, profile, cwd, false)).box!;
    box.plan.ro.push(home);
    const child = launch("/bin/sh", ["-ec", 'test ! -e "$HOME/.ssh/example"; test ! -s "$HOME/.git-credentials"; test ! -e "$HOME/.cache/sample/login"; test -d "$HOME/project"'],
      { cwd, ownSandbox: box });
    let errors = "";
    child.stderr.on("data", chunk => errors += chunk);
    expect((await once(child, "close"))[0], errors).toBe(0);
  } finally {
    unregister(); vi.unstubAllEnvs(); app.db.close();
    rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

it.skipIf(!support.ok)("浏览器登录与其他运行材料隐藏，本轮目录和技能按用途挂载 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "sandbox-home-"));
  vi.stubEnv("HOME", home);
  const app = await testApp();
  const work = join(home, "project");
  const skill = join(app.home, "library", "_skills", "fixture");
  const hub = join(app.home, "agent-skills", "hubs", "group");
  const inbox = join(app.home, "artifacts", "inbox", "sample");
  const other = join(app.runsDir, "other", "scratch");
  const profiles = [".config/google-chrome", ".config/chromium", ".config/microsoft-edge", ".mozilla/firefox", ".config/mozilla/firefox"];
  try {
    for (const dir of [work, skill, hub, inbox, other, ...profiles.map(p => join(home, p))]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "fixture"), "example");
    }
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "example", transport: "acp", command: "/bin/sh" });
    const box = (await ownRun(app, profile, work, false, "sample", { inbox })).box!;
    box.plan.ro.push(home); // The fake HOME lives under the private /tmp.
    const child = launch("/bin/sh", ["-ec", `
      test -r "$1/fixture"; test ! -w "$1/fixture"
      test -w "$OMEM_RUN_DIR"; test -w "$OMEM_ARTIFACTS"
      test ! -e "$2/fixture"; test ! -e "$3/omem.db"
      test -r "$4/fixture"; test ! -w "$4/fixture"
      shift 4
      for dir do test ! -e "$HOME/$dir/fixture" || exit 1; done
    `, "sh", skill, other, app.home, hub, ...profiles], { cwd: work, ownSandbox: box, env: { OMEM_ARTIFACTS: inbox } });
    let error = "";
    child.stderr.on("data", data => error += data);
    expect((await once(child, "close"))[0], error).toBe(0);
  } finally { vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("运行开始后新建的登录文件在只读 HOME 里仍不可用 " + (support.reason ?? ""), async () => {
  const home = mkdtempSync(join(tmpdir(), "future-login-"));
  vi.stubEnv("HOME", home);
  const app = await testApp();
  try {
    const cwd = join(home, "project");
    mkdirSync(cwd);
    app.config.agents.ownSandbox = { mode: "require", loginPaths: ["~/.netrc"], hidden: [], writable: [] };
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    const box = (await ownRun(app, profile, cwd, false)).box!;
    box.plan.ro.push(home);
    const child = launch("/bin/sh", ["-ec", 'echo ready; read line; test ! -s "$HOME/.netrc"'], { cwd, ownSandbox: box });
    let errors = "";
    child.stderr.on("data", chunk => errors += chunk);
    const closed = once(child, "close");
    expect(await Promise.race([once(child.stdout, "data").then(([b]) => String(b).trim()), closed.then(() => errors)])).toBe("ready");
    expect(existsSync(join(home, ".netrc"))).toBe(false);
    writeFileSync(join(home, ".netrc"), "fixture");
    child.stdin.end("check\n");
    expect((await closed)[0], errors).toBe(0);
  } finally {
    vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

it.skipIf(!support.ok)("npm 配置保留源和代理，登录行在沙箱内不可见 " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "npm-config-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  vi.stubEnv("HOME", home);
  try {
    const registry = "@example:registry=https://registry.example.org/\r\nproxy=http://proxy.example.org/\r\ncafile=/etc/ssl/example.pem\r\n";
    const auth = ["//registry.example.org/:_authToken=fixture", "_auth=fixture", "_password=fixture",
      "username=fixture", "certfile=/private/client", "keyfile=/private/key"].join("\n");
    app.config.agents.ownSandbox.mode = "require";
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    const neighbor = join(home, "neighbor");
    writeFileSync(neighbor, "fixture");
    for (const contents of [registry, registry + auth]) {
      writeFileSync(join(home, ".npmrc"), contents);
      const box = (await ownRun(app, profile, cwd, false)).box!;
      box.plan.ro.push(home);
      const npmrc = join(home, ".npmrc");
      const { args, pinned } = bwrapArgs({ ...box.plan, cwd, command: "/bin/sh", args: [] }, npmrc);
      expect(pinned.has(neighbor)).toBe(true);
      const index = args.indexOf("--ro-bind-data");
      expect(args.slice(index, index + 3)).toEqual(["--ro-bind-data", "3", npmrc]);
      expect(index).toBeLessThan(args.indexOf("--remount-ro"));
      const child = launch("/bin/sh", ["-ec", 'test ! -w "$HOME/.npmrc"; grep -qx fixture "$HOME/neighbor"; cat "$HOME/.npmrc"'],
        { cwd, ownSandbox: box, env: { OMEM_DESKTOP_TOOLS: "off" } });
      let output = "", errors = "";
      child.stdout.on("data", b => output += b);
      child.stderr.on("data", b => errors += b);
      expect((await once(child, "close"))[0], errors).toBe(0);
      expect(output).toBe(registry);
      expect(readFileSync(join(home, ".npmrc"), "utf8")).toBe(contents);
    }
  } finally {
    vi.unstubAllEnvs(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

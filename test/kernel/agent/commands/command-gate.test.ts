import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { GATE_EXIT, gateBurst, matchCommandRule, syncCommandGate } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { agentToolEnv } from "../../../../src/agents/tool-cli.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { issueToolToken } from "../../../../src/agents/tools.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import type { App } from "../../../../src/core/app.ts";
import { commandRuleSchema, type CommandRule } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

/**
 * Command rules (src/kernel/agent/commands/command-gate.ts) end to end: a fake `acmectl`, the generated wrappers in
 * front of PATH, and a real omem server the wrapper asks. Windows differences are noted per case.
 */
const win = process.platform === "win32";
const rule = (r: Partial<CommandRule> & { command: string }) => commandRuleSchema.parse(r);

/** Git Bash on Windows (never WSL's bash.exe in System32); plain bash elsewhere. */
function findBash(): string | null {
  if (!win) return spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0 ? "bash" : null;
  for (const p of ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"]) if (existsSync(p)) return p;
  return null;
}
function findPython(): string | null {
  for (const p of win ? ["python", "py"] : ["python3", "python"]) {
    const r = spawnSync(p, ["-c", "import subprocess"], { stdio: "ignore", windowsHide: true });
    if (r.status === 0) return p;
  }
  return null;
}

let app: App;
let server: FastifyInstance;
let realDir: string;
let runId: string;
let token: string;
let conversationId: string;

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
function envWith(extra: Record<string, string | undefined> = {}) {
  const guarded = syncCommandGate(app.home, app.config.security.commandRules);
  const env: Record<string, string | undefined> = { ...process.env, OMEM_URL: app.baseUrl, OMEM_TOKEN: token, ...extra };
  env[pathKey] = [guarded, realDir, process.env[pathKey]].filter(Boolean).join(delimiter);
  return env;
}

function exec(cmd: string, args: string[], env: Record<string, string | undefined>, opts: { shell?: boolean } = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    // Never spawnSync: the omem server answering the wrapper runs in this same process.
    const p = spawn(cmd, args, { env: env as NodeJS.ProcessEnv, shell: opts.shell ?? false, windowsHide: true });
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    p.on("error", (e) => resolve({ code: -1, out, err: err + e.message }));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}
/** `acmectl …` as a shell would find it: directly through PATH on Unix, through cmd.exe on Windows (.cmd needs a shell). */
const acmectl = (args: string[], env = envWith()) => (win ? exec(`acmectl ${args.join(" ")}`, [], env, { shell: true }) : exec("acmectl", args, env));

async function pendingAsk(command: string, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const a = (await listAsks(app, { status: "pending" })).find((x) => x.handler === "command-gate" && x.question.includes(command));
    if (a) return a;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("没有等到审批");
}

beforeAll(async () => {
  app = await testApp();
  realDir = mkdtempSync(join(tmpdir(), "omem-acme-"));
  if (win) writeFileSync(join(realDir, "acmectl.cmd"), "@echo REAL %*\r\n");
  else {
    writeFileSync(join(realDir, "acmectl"), '#!/bin/sh\necho REAL "$@"\n');
    chmodSync(join(realDir, "acmectl"), 0o755);
  }
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  conversationId = (await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" })).id;
  runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "ask", "personal", "running", "测试运行", JSON.stringify({ conversationId }), new Date().toISOString());
  token = issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" });
});
afterAll(async () => {
  await server?.close();
});

describe("command rules", () => {
  it("matches the first rule in order; allow opens a hole in a wider rule", () => {
    const rules = [rule({ command: "acmectl", args: "^status\\b", action: "allow" }), rule({ command: "acmectl", action: "approve" })];
    expect(matchCommandRule(rules, "acmectl", ["status"])?.rule.action).toBe("allow");
    expect(matchCommandRule(rules, "acmectl", ["deploy", "prod"])?.index).toBe(1);
    expect(matchCommandRule(rules, "other", [])).toBeNull();
    expect(() => rule({ command: "bin/acmectl" })).toThrow();
    expect(() => rule({ command: "acmectl", args: "(" })).toThrow();
    expect(() => rule({ command: "acmectl", approver: "someone" })).toThrow();
  });

  it("with no rules there are no wrappers and PATH is left alone", () => {
    const home = mkdtempSync(join(tmpdir(), "omem-gate-"));
    expect(syncCommandGate(home, [rule({ command: "acmectl" })])).toBeTruthy();
    expect(existsSync(join(home, "bin", "guarded", "acmectl"))).toBe(true);
    expect(syncCommandGate(home, [])).toBeNull();
    expect(existsSync(join(home, "bin", "guarded"))).toBe(false);
    const env = agentToolEnv(home, "http://127.0.0.1:1", "ot_x", null);
    expect(env.OMEM_COMMAND_GATE).toBeUndefined();
    expect((env[pathKey] ?? "").split(delimiter)).not.toContain(join(home, "bin", "guarded"));
    const guarded = agentToolEnv(home, "http://127.0.0.1:1", "ot_x", join(home, "bin", "guarded"));
    expect(guarded[pathKey]!.split(delimiter)[0]).toBe(join(home, "bin", "guarded"));
  });

  it.skipIf(win)("excludes a guarded directory reached through a symlink alias", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const env = envWith();
    const guarded = join(app.home, "bin", "guarded");
    const alias = join(mkdtempSync(join(tmpdir(), "omem-gate-alias-")), "guarded");
    symlinkSync(guarded, alias, "dir");
    env[pathKey] = [alias, realDir, process.env[pathKey]].filter(Boolean).join(delimiter);
    const r = await acmectl(["status"], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("REAL status");
    expect(r.err).toBe("");
  });

  it.skipIf(win)("skips a wrapper file alias outside the guarded directory", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const env = envWith();
    const aliasDir = mkdtempSync(join(tmpdir(), "omem-gate-file-alias-"));
    symlinkSync(join(app.home, "bin", "guarded", "acmectl"), join(aliasDir, "acmectl"));
    env[pathKey] = [aliasDir, realDir, process.env[pathKey]].filter(Boolean).join(delimiter);
    const r = await acmectl(["status"], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("REAL status");
    expect(r.err).toBe("");
  });

  it("skips another data directory's wrappers, so two of them on PATH cannot start each other", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const other = mkdtempSync(join(tmpdir(), "omem-gate-other-"));
    const otherDir = syncCommandGate(other, [rule({ command: "acmectl", args: "^deploy" })])!;
    const env = envWith();
    env[pathKey] = [syncCommandGate(app.home, app.config.security.commandRules), otherDir, realDir, process.env[pathKey]].filter(Boolean).join(delimiter);
    const r = await acmectl(["status"], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain("REAL status");
  });

  it("refuses when wrappers are already nested too deep", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const r = await acmectl(["status"], envWith({ OMEM_GATE_DEPTH: "8" }));
    expect(r.code).toBe(GATE_EXIT);
    expect(r.out).not.toContain("REAL");
    expect(r.err).toContain("循环启动");
  });

  it.skipIf(process.platform !== "linux")("runs past a forwarder that execs the next program of the same name on PATH", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    // Like a devbox's helper: skips only its own file, execs the first other `acmectl` on PATH (our wrapper comes first).
    const forwarderDir = mkdtempSync(join(tmpdir(), "omem-gate-forwarder-"));
    const self = join(forwarderDir, "acmectl");
    writeFileSync(self, `#!/usr/bin/env bash\nIFS=':' read -r -a dirs <<< "$PATH"\nfor d in "\${dirs[@]}"; do\n  c="$d/acmectl"\n  [ -x "$c" ] && [ "$c" != "${self}" ] && exec "$c" "$@"\ndone\nexit 127\n`);
    chmodSync(self, 0o755);
    const env = envWith();
    env[pathKey] = [syncCommandGate(app.home, app.config.security.commandRules), forwarderDir, realDir, process.env[pathKey]].filter(Boolean).join(delimiter);
    const r = await acmectl(["status", "a b"], env);
    expect(r.err).not.toContain("循环启动");
    expect(r.out).toContain("REAL status a b");
    expect(r.code).toBe(0);
    // A different call from the program the wrapper started is still refused.
    writeFileSync(self, `#!/bin/sh\nexec acmectl other\n`);
    const loop = await acmectl(["status"], env);
    expect(loop.code).toBe(GATE_EXIT);
    expect(loop.err).toContain("循环启动");
  });

  it("the server refuses the same call repeated too fast", () => {
    const key = `burst-${Math.random()}`;
    const at = Date.now();
    for (let i = 0; i < 60; i++) expect(gateBurst(key, at + i)).toBe(false);
    expect(gateBurst(key, at + 60)).toBe("first");
    expect(gateBurst(key, at + 61)).toBe("again");
    expect(gateBurst(key, at + 120_000)).toBe(false);
  });

  it("a call no rule matches runs the real command", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const r = await acmectl(["status"]);
    expect(r.err).toBe("");
    expect(r.out).toContain("REAL status");
    expect(r.code).toBe(0);
  });

  it("approved while it waits: runs; refused: exit 126", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy", waitSeconds: 30, note: "改线上配置" })];
    const ok = acmectl(["deploy", "prod"]);
    // Over before it asked: say what it printed.
    const early = ok.then((r): never => { throw new Error(`没有问就结束了（${r.code}）：${r.out}${r.err}`); });
    early.catch(() => {});
    const a = await Promise.race([pendingAsk("acmectl deploy prod"), early]);
    expect(a.question).toContain("acmectl deploy prod");
    expect(a.question).toContain("改线上配置");
    await answerAsk(app, a.id, { approved: true, by: "owner" });
    const r = await ok;
    expect(r.out).toContain("REAL deploy prod");
    expect(r.code).toBe(0);

    const no = acmectl(["deploy", "staging"]);
    const b = await pendingAsk("acmectl deploy staging");
    await answerAsk(app, b.id, { approved: false, text: "先等发布窗口", by: "owner" });
    const d = await no;
    expect(d.code).toBe(GATE_EXIT);
    expect(d.err).toContain("拒绝");
    expect(d.err).toContain("先等发布窗口");
    expect(d.out).not.toContain("REAL");
    const actions = (await all<{ action: string }>(app.db, "select action from audit_events where action like 'command.%'")).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["command.ask", "command.approve", "command.allow", "command.reject"]));
    expect((await all(app.db, "select 1 from run_events where run_id = ? and type = 'status' and json_extract(data, '$.commandGate.command') = 'acmectl'", runId)).length).toBeGreaterThan(0);
  }, 60_000);

  it("tells the wrapper it is working on a call before the approval it waits for", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy", waitSeconds: 30 })];
    const notices: number[] = [];
    const reply = new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const req = http.request(new URL("/api/command-gate", app.baseUrl), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (d: string) => (body += d)).on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("information", (info) => notices.push(info.statusCode));
      req.on("error", reject);
      req.end(JSON.stringify({ command: "acmectl", args: ["deploy", "canary"], cwd: app.home, credentialExecution: true }));
    });
    const a = await pendingAsk("acmectl deploy canary");
    for (let i = 0; i < 100 && !notices.length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(notices).toEqual([102]);
    await answerAsk(app, a.id, { approved: false, text: "先不发", by: "owner" });
    const r = await reply;
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ decision: "deny" });
  }, 30_000);

  it("in a sandbox the wrapper waits past a few seconds of silence, since it cannot fall back to running offline", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-gate-sandbox-"));
    syncCommandGate(home, [], true);
    // A host busy for a while before it answers, without a 102.
    const slow = http.createServer((req, res) => {
      req.resume();
      setTimeout(() => res.setHeader("content-type", "application/json").end(JSON.stringify({ decision: "deny", message: "迟到的答复" })), 5_500);
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
      const r = await exec(process.execPath, [join(home, "bin", "command-gate.mjs"), "git", "push", "origin"], { ...process.env, OMEM_URL: url, OMEM_TOKEN: "ot_test" });
      expect(r.code).toBe(GATE_EXIT);
      expect(r.err).toContain("迟到的答复");
      expect(r.err).not.toContain("请求超时");
    } finally {
      slow.close();
    }
  }, 30_000);

  it("not approved in time: held with the message; a later approval wakes the run; once means once", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^migrate", waitSeconds: 5, reuse: "once" })];
    const r = await acmectl(["migrate", "--all"]);
    expect(r.code).toBe(GATE_EXIT);
    expect(r.err).toContain("需要 主人 批准");
    expect(r.err).toContain("不要改用其他路径或方式绕过");
    const a = await pendingAsk("acmectl migrate --all");
    await answerAsk(app, a.id, { approved: true, by: "owner" });
    // Woken: a note in its conversation and a turn queued for it.
    const woke = await all<{ text: string }>(app.db, "select text from messages where conversation_id = ? and json_extract(meta, '$.wake') is not null", conversationId);
    expect(woke.some((m) => m.text.includes("已批准命令") && m.text.includes("acmectl migrate --all"))).toBe(true);
    expect((await all(app.db, "select 1 from runs where kind = 'ask' and json_extract(input, '$.conversationId') = ? and json_extract(input, '$.wake') = 1", conversationId)).length).toBe(1);
    // The same command again (same conversation): through, once.
    const again = await acmectl(["migrate", "--all"]);
    expect(again.out).toContain("REAL migrate --all");
    const third = await acmectl(["migrate", "--all"]);
    expect(third.code).toBe(GATE_EXIT);
    expect(third.err).toContain("需要 主人 批准");
  }, 60_000);

  it("window reuse lets the same command through until it expires", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^rotate", waitSeconds: 30, reuse: "window" })];
    const first = acmectl(["rotate"]);
    await answerAsk(app, (await pendingAsk("acmectl rotate")).id, { approved: true, by: "owner" });
    expect((await first).out).toContain("REAL rotate");
    expect((await acmectl(["rotate"])).out).toContain("REAL rotate");
    expect((await acmectl(["rotate"])).out).toContain("REAL rotate");
  }, 60_000);

  describe("calls from scripts are held the same way", () => {
    const bash = findBash();
    const python = findPython();
    const denyDrop = () => (app.config.security.commandRules = [rule({ command: "acmectl", args: "^drop", action: "deny", note: "删库" })]);

    it.skipIf(!bash)("bash -c", async () => {
      denyDrop();
      const held = await exec(bash!, ["-c", "acmectl drop users"], envWith());
      expect(held.code).toBe(GATE_EXIT);
      expect(held.err).toContain("不允许");
      const through = await exec(bash!, ["-c", "acmectl status"], envWith());
      expect(through.out).toContain("REAL status");
    }, 30_000);

    // On Windows Node finds only .exe / .com without a shell, so a .cmd command is run with shell: true there.
    it("node child_process.execFileSync", async () => {
      denyDrop();
      const code = win
        ? "try{require('child_process').execFileSync('acmectl drop users',{stdio:'inherit',shell:true})}catch(e){process.exit(e.status)}"
        : "try{require('child_process').execFileSync('acmectl',['drop','users'],{stdio:'inherit'})}catch(e){process.exit(e.status)}";
      const held = await exec(process.execPath, ["-e", code], envWith());
      expect(held.code).toBe(GATE_EXIT);
      expect(held.err).toContain("删库");
    }, 30_000);

    // Same on Windows: CreateProcess looks for .exe only, so the list form needs shell=True for a .cmd.
    it.skipIf(!python)("python subprocess.run", async () => {
      denyDrop();
      const code = win ? "import subprocess,sys; sys.exit(subprocess.run('acmectl drop users', shell=True).returncode)" : "import subprocess,sys; sys.exit(subprocess.run(['acmectl','drop','users']).returncode)";
      const held = await exec(python!, ["-c", code], envWith());
      expect(held.code).toBe(GATE_EXIT);
    }, 30_000);
  });

  it("a rule's script runs with the wrappers in front of PATH and a token of its own", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^drop", action: "deny" })];
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const { runScript } = await import("../../../../src/loops/rules/script.ts");
    // Scripts run as .mjs.
    const code = `import { execFileSync } from "node:child_process";\nexecFileSync(${win ? `"acmectl drop users", { stdio: "inherit", shell: true }` : `"acmectl", ["drop", "users"], { stdio: "inherit" }`});`;
    const input = { ruleId: "rule_x", ruleName: "测试", runtime: "node", code, timeoutSec: 30, event: { type: "schedule" }, approval: { by: "none", status: "none" } };
    const r = await createRun(app, { userId: "owner", kind: "rule-script", spaceId: "personal", title: "t", input });
    // The script's own PATH does not have the fake command's directory: put it there for this test.
    const before = process.env[pathKey];
    process.env[pathKey] = [realDir, before].join(delimiter);
    try {
      await expect(runScript(app, r)).rejects.toThrow(/退出码/);
    } finally {
      process.env[pathKey] = before;
    }
    expect((await all(app.db, "select 1 from audit_events where action = 'command.deny' and json_extract(detail, '$.runId') = ?", r.id)).length).toBe(1);
  }, 30_000);

  it("boundary: calling the real command by its absolute path is not intercepted", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^drop", action: "deny" })];
    const real = join(realDir, win ? "acmectl.cmd" : "acmectl");
    const r = win ? await exec(`"${real}" drop users`, [], envWith(), { shell: true }) : await exec(real, ["drop", "users"], envWith());
    expect(r.out).toContain("REAL drop users");
  });

  it("fails closed without a token or when omem cannot be reached", async () => {
    app.config.security.commandRules = [rule({ command: "acmectl", args: "^deploy" })];
    const noToken = await acmectl(["status"], envWith({ OMEM_TOKEN: undefined }));
    expect(noToken.code).toBe(GATE_EXIT);
    expect(noToken.err).toContain("OMEM_TOKEN");
    expect(noToken.out).not.toContain("REAL");
    const badToken = await acmectl(["status"], envWith({ OMEM_TOKEN: "ot_nope" }));
    expect(badToken.code).toBe(GATE_EXIT);
    const down = await acmectl(["status"], envWith({ OMEM_URL: "http://127.0.0.1:1" }));
    expect(down.code).toBe(GATE_EXIT);
    expect(down.err).toContain("连不上 omem");
    expect(down.err).not.toContain("不让联网");
    // A command sandbox without network refuses the connection itself: the agent is told to retry with network.
    const preload = join(realDir, "no-network.cjs");
    writeFileSync(preload, `const net = require("node:net");
net.Socket.prototype.connect = function () { process.nextTick(() => this.destroy(Object.assign(new Error("connect EPERM 127.0.0.1"), { code: "EPERM" }))); return this; };`);
    const sandboxed = await acmectl(["status"], envWith({ NODE_OPTIONS: `--require ${preload}` }));
    expect(sandboxed.code).toBe(GATE_EXIT);
    expect(sandboxed.err).toContain("connect EPERM");
    expect(sandboxed.err).toContain("申请联网权限");
    expect(sandboxed.out).not.toContain("REAL");
  });

  it("only the owner reads or changes the rules; the general settings route leaves them alone", async () => {
    const putRule = (argsRegex: string) => server.inject({ method: "PUT", url: "/api/security/operation-rules", payload: { rules: [{
      id: "deploy", revision: 1, enabled: true, action: "approve", approval: { approver: "owner" },
      match: { kind: "command", executable: "acmectl", argsRegex },
    }] } });
    const put = await putRule("^deploy");
    expect(put.statusCode).toBe(200);
    expect(app.config.security.commandRules).toHaveLength(1);
    expect((await putRule("(")).statusCode).toBe(400);
    await server.inject({ method: "PUT", url: "/api/settings", payload: { security: { commandRules: [] } } });
    expect(app.config.security.commandRules).toHaveLength(1);
    // The gate route is not for other machines or other credentials.
    const remote = await server.inject({ method: "POST", url: "/api/command-gate", remoteAddress: "192.0.2.5", headers: { authorization: `Bearer ${token}` }, payload: { command: "acmectl", args: [] } });
    expect(remote.statusCode).toBe(403);
  });
});

it.skipIf(win || !sandboxSupport().ok)("沙箱里的 aad：本轮自己起的显示（套接字在本轮的 /tmp 里）当场运行，别的显示照旧问 omem", async () => {
  const root = mkdtempSync(join("/var/tmp", "omem-gate-display-"));
  try {
    const home = join(root, "home"), bin = join(root, "bin");
    syncCommandGate(home, [], true);
    mkdirSync(bin);
    writeFileSync(join(bin, "aad"), "#!/bin/sh\necho \"LOCAL aad $* on $DISPLAY\"\n");
    chmodSync(join(bin, "aad"), 0o755);
    const gate = join(home, "bin", "command-gate.mjs");
    const inside = [
      // The sandbox mounts the PATH program here (command-mounts.ts); the PATH name itself leads back to the gate.
      `mkdir -p /tmp/.X11-unix /tmp/.omem-programs && cp "${join(bin, "aad")}" /tmp/.omem-programs/aad`,
      `python3 -c "import socket; socket.socket(socket.AF_UNIX).bind('/tmp/.X11-unix/X93')"`,
      `DISPLAY=:93 "${process.execPath}" "${gate}" aad apps; echo "own=$?"`,
      `DISPLAY=:94 "${process.execPath}" "${gate}" aad apps; echo "other=$?"`,
    ].join("\n");
    const env = { PATH: ["/usr/bin", "/bin"].join(delimiter), HOME: home };
    const r = await exec(sandboxSupport().bwrap!, ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--", "/bin/sh", "-c", inside], env);
    expect(r.out).toContain("LOCAL aad apps on :93");
    expect(r.out).toContain("own=0");
    expect(r.out).not.toContain("on :94");
    expect(r.out).toContain(`other=${GATE_EXIT}`);
    expect(r.err).toContain("OMEM_TOKEN");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

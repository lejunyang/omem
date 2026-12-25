import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { commandGateCheck, sawCommandGate, watchCommandGate } from "../../../../src/kernel/agent/commands/command-gate-watch.ts";
import { digest } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { audit } from "../../../../src/kernel/identity/permissions.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { addRunEvent, createRun, runEvents, startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, ensureConversation } from "../../../../src/kernel/agent/session/threads.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { commandRuleSchema } from "../../../../src/core/config.ts";
import { one, run, dbTurn } from "../../../../src/core/db.ts";
import { healthReport } from "../../../../src/kernel/base/diagnostics/health.ts";
import { collectCase } from "../../../../src/loops/improve/evals/cases.ts";
import { LiveCommandCache, replayIgnoreOptions } from "../../../../src/loops/improve/evals/live-command.ts";
import { compareConfigs, getEval, startEval, summaryLine } from "../../../../src/loops/improve/evals/run.ts";
import { commandKey, NO_DATA, readTape, recordCommand, TapeReplay } from "../../../../src/loops/improve/evals/tape.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

vi.mock("../../../../src/core/git.ts", async original => ({ ...await original<typeof import("../../../../src/core/git.ts")>(), ensureLibraryRepo: () => {}, commitLibrary: () => null }));

const timestamp = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400_000).toISOString();

describe.skipIf(process.platform === "win32")("command replay", () => {
  let app: App;
  let server: FastifyInstance;
  let bin: string;
  let counter: string;
  let removeCredential: () => void;
  const tokens: string[] = [];
  const newRun = async (kind: "ask" | "eval-arm" = "ask") => {
    const r = await dbTurn(async () => {
      const r = await createRun(app, { userId: "owner", kind, spaceId: "personal", title: "示例查询", input: {} });
      await run(app.db, "update runs set status='done' where id=?", r.id);
      return r;
    });
    return r;
  };
  const path = (dir: string) => [dir, process.env.PATH].join(delimiter);
  const calls = () => existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0;
  const context = (id: string, view?: Parameters<typeof issueToolToken>[0]["view"]) => {
    const token = issueToolToken({ runId: id, userId: "owner", spaceId: "personal", spaces: null, tools: null, actor: "agent", view });
    tokens.push(token);
    return token;
  };
  const exec = (args: string[], token: string, cwd = app.home) => new Promise<{ code: number | string; stdout: string; stderr: string }>(done => {
    execFile("acmectl", args, { cwd, env: { ...process.env, PATH: path([commandGateDir(app), bin].join(delimiter)), OMEM_URL: app.baseUrl, OMEM_TOKEN: token } },
      (e, stdout, stderr) => done({ code: e?.code ?? 0, stdout, stderr }));
  });
  const resultRoot = (id: string) => { const dir = join(app.home, id); mkdirSync(dir); return dir; };
  const arm = async (tape: TapeReplay, live: LiveCommandCache, asOf = timestamp(1)) => {
    const r = await newRun("eval-arm"), cwd = resultRoot(r.id);
    return { id: r.id, cwd, token: context(r.id, { tape, asOf, commandReplay: { root: cwd, live } }) };
  };

  beforeAll(async () => {
    app = await testApp();
    bin = join(app.home, "fake-bin");
    counter = join(app.home, "calls.txt");
    mkdirSync(bin);
    writeFileSync(join(bin, "acmectl"), `#!/bin/sh
if [ "$2" = --isolated ]; then
  printf '%s\\n' "$DEMO_REPLAY_TOKEN" > "$3"
  exit $?
fi
printf '%s\\n' "$*" >> ${JSON.stringify(counter)}
if [ "$1" = files ]; then
  printf '结果\\n' > "$2"
  head -c 1200000 /dev/zero > "\${3#*=}"
  head -c 2100000 /dev/zero > "$4"
  printf '原路径\\n' > "$5"
  printf '不覆盖\\n' > "$6"
fi
printf 'REAL %s\\n' "$*"
`, { mode: 0o755 });
    vi.stubEnv("PATH", path(bin));
    removeCredential = await registerCredential("test-replay", {
      id: "login", name: "示例登录", login: async () => ({ user: "demo" }),
      provides: { commands: [{ name: "acmectl", loginEnv: ["DEMO_REPLAY_TOKEN"],
        readOnly: [{ subcommand: ["lookup"], options: { mutate: false } }],
        replay: { ignoreOptions: ["--limit", "--format", "-o"], live: [{ match: { subcommand: ["lookup"] }, days: 3 }] },
        judge: call => call.argv.includes("--plugin-approval") ? { action: "approve" } : null,
      }] },
    }, undefined, app);
    app.config.security.commandRules = [
      commandRuleSchema.parse({ command: "acmectl", args: "^lookup --approve", action: "approve" }),
      commandRuleSchema.parse({ command: "acmectl", args: "^lookup --deny", action: "deny" }),
    ];
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  });
  afterAll(async () => {
    for (const token of tokens) await revokeToolToken(token);
    removeCredential?.();
    await server?.close();
    stopWorker();
    app?.db.close();
    if (app) rmSync(app.home, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it("flags missing wrapper calls on each run, but sends the service alert only once that day", async () => {
    const execute = async (id: string, command: unknown, callId = "one") => {
      await addRunEvent(app, id, "tool", { id: callId, kind: "execute", status: "in_progress", input: { command } });
      await addRunEvent(app, id, "tool", { id: callId, status: "completed" });
    };
    const warnings = async (id: string) => (await runEvents(app, id)).filter(e => e.type === "status" && (e.data as { kind?: string }).kind === "command-gate-bypass");
    const guarded = commandGateDir(app)!;
    const seen = (await newRun()).id;
    const stopSeen = watchCommandGate(app, seen, guarded);
    await exec(["lookup"], context(seen));
    await execute(seen, ["acmectl", "lookup"]);
    await execute(seen, "echo 'acmectl lookup'; command -v acmectl", "quoted");
    expect(await warnings(seen)).toHaveLength(0);
    const count = async () => (await one<{ n: number }>(app.db, "select count(*) n from notifications where title like '受管命令缺少拦截记录%'"))!.n;
    for (const mode of ["login", "pipeline", "partial"]) {
      const id = (await newRun()).id;
      const stop = watchCommandGate(app, id, guarded);
      if (mode === "partial") await exec(["lookup"], context(id));
      await execute(id, mode === "login" ? ["bash", "-lc", "acmectl lookup > /tmp/example.log"] : mode === "pipeline" ? "printf data | acmectl lookup" : "acmectl lookup; acmectl lookup; acmectl lookup");
      expect(await warnings(id)).toEqual([expect.objectContaining({ data: expect.objectContaining({ text: expect.stringContaining("omem setup shell-gate") }) })]);
      expect(await count()).toBe(1);
      stop();
    }
    expect((await healthReport(app)).alerts).toContainEqual(expect.objectContaining({ kind: "command-gate-bypass" }));
    expect((await healthReport(app, Date.now() + 86400_000)).alerts.some(a => a.kind === "command-gate-bypass")).toBe(false);
    stopSeen();
  });

  it("checks login-shell resolution using the same gate environment", async () => {
    const dir = join(app.home, "shell-check");
    mkdirSync(dir);
    const bash = join(dir, "bash");
    // Emulate a login file in a fixture without reading or modifying the account's files.
    writeFileSync(bash, `#!/bin/sh\n[ "$1" = -lc ] && [ -n "$OMEM_COMMAND_GATE" ] || exit 1\nPATH=${JSON.stringify(bin)}:$PATH\nexport PATH\nshift\nexec /bin/sh -c "$@"\n`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = path(dir);
    try {
      expect(await commandGateCheck(app)).toMatchObject({ status: "warning", mismatched: ["acmectl"] });
      writeFileSync(bash, `#!/bin/sh\nshift\nexec /bin/sh -c "$@"\n`, { mode: 0o755 });
      // zsh's special path array is tied to PATH. Check more than one name, including in zsh.
      const extra = join(commandGateDir(app)!, "secondctl");
      writeFileSync(extra, "#!/bin/sh\n", { mode: 0o755 });
      try {
        if (existsSync("/usr/bin/zsh"))
          writeFileSync(join(dir, "zsh"), '#!/bin/sh\nshift\nexec /usr/bin/zsh -f -c "$@"\n', { mode: 0o755 });
        expect(await commandGateCheck(app)).toMatchObject({ status: "ok" });
      } finally { rmSync(extra, { force: true }); }
    } finally { process.env.PATH = previous; }
  });

  it("records changed text and binary files, replays under the arm's cwd, and skips unsafe paths", async () => {
    const r = await newRun(), cwd = resultRoot(r.id);
    const cache = new LiveCommandCache(new AbortController().signal);
    const tape = new TapeReplay([]);
    const replay = await arm(tape, cache);
    const absolute = join(replay.cwd, "absolute.txt");
    const outside = join(app.home, "untouched.txt");
    const args = ["files", "relative.txt", "--destination=binary.dat", "oversize.dat", absolute, outside, "unchanged.txt"];
    for (const file of ["relative.txt", "unchanged.txt"]) writeFileSync(join(cwd, file), "原内容\n");
    expect((await exec(args, context(r.id), cwd)).code).toBe(0);
    const entries = readTape(app, r.id)!;
    expect(entries[0].files?.map(({ path, encoding }) => [path, encoding])).toEqual([
      ["relative.txt", "utf8"], ["binary.dat", "base64"], [absolute, "utf8"], [outside, "utf8"],
    ]);
    rmSync(absolute);
    writeFileSync(outside, "保留\n");
    const replayTape = new TapeReplay(entries);
    const token = context(replay.id, { tape: replayTape, asOf: timestamp(1), commandReplay: { root: replay.cwd, live: cache } });
    const before = calls();
    const out = await exec(args, token, replay.cwd);
    expect(out).toMatchObject({ code: 0, stderr: expect.stringContaining(outside) });
    expect(calls()).toBe(before);
    expect(readFileSync(join(replay.cwd, "relative.txt"), "utf8")).toBe("结果\n");
    expect(readFileSync(join(replay.cwd, "binary.dat"))).toEqual(Buffer.alloc(1200000));
    expect(readFileSync(absolute, "utf8")).toBe("原路径\n");
    expect(readFileSync(outside, "utf8")).toBe("保留\n");
    expect(existsSync(join(replay.cwd, "oversize.dat"))).toBe(false);
    rmSync(join(replay.cwd, "relative.txt"));
    symlinkSync(outside, join(replay.cwd, "relative.txt"));
    expect((await exec(args, token, replay.cwd)).stderr).toContain("relative.txt");
    expect(readFileSync(outside, "utf8")).toBe("保留\n");
  });

  it("can share identical restored data at an absolute tmp path without clobbering a different file", async () => {
    const file = join(tmpdir(), `omem-output-${randomUUID()}`);
    const args = ["files", file];
    const entries = [{ at: timestamp(1), t: "command" as const, name: "acmectl", args, text: "", files: [{ path: file, encoding: "utf8" as const, data: "录下的文件" }] }];
    const cache = new LiveCommandCache(new AbortController().signal);
    const a = await arm(new TapeReplay(entries), cache), b = await arm(new TapeReplay(entries), cache);
    try {
      const results = await Promise.all([exec(args, a.token, a.cwd), exec(args, b.token, b.cwd)]);
      expect(results).toEqual(Array.from({ length: 2 }, () => ({ code: 0, stdout: "", stderr: "" })));
      expect(readFileSync(file, "utf8")).toBe("录下的文件");
      writeFileSync(file, "已有的内容");
      expect((await exec(args, b.token, b.cwd)).stderr).toContain("跳过录像里的文件");
      expect(readFileSync(file, "utf8")).toBe("已有的内容");
    } finally { rmSync(file, { force: true }); }
  });

  it("ignores only the declared options when looking for the original call", () => {
    const tape = new TapeReplay([{ at: timestamp(1), t: "command", name: "acmectl", args: ["lookup", "--zone=a", "--limit", "5", "-o=a.log"], text: "当时的结果" }], replayIgnoreOptions);
    expect(tape.command("acmectl", ["lookup", "--format=json", "--limit=8", "--zone", "a"]).stdout).toBe("当时的结果");
    expect(tape.command("acmectl", ["lookup", "--zone=b"]).stderr).toContain(NO_DATA);
    expect(commandKey("acmectl", ["lookup", "--", "--limit=5"], ["--limit"])).not.toBe(commandKey("acmectl", ["lookup", "--", "--limit=8"], ["--limit"]));
  });

  it("queries a recent read once across arms; misses old, write, denied and approval calls", async () => {
    const cache = new LiveCommandCache(new AbortController().signal);
    const first = new TapeReplay([]), second = new TapeReplay([]), old = new TapeReplay([]);
    const a = await arm(first, cache), b = await arm(second, cache), c = await arm(old, cache, timestamp(4));
    const args = ["lookup", "--zone=b"];
    const before = calls();
    const results = await Promise.all([exec(args, a.token, a.cwd), exec(args, b.token, b.cwd)]);
    expect(results[0]).toMatchObject({ code: 0, stdout: "REAL lookup --zone=b\n", stderr: expect.stringContaining("实时查询") });
    expect(results[1]).toEqual(results[0]);
    expect(first.live).toEqual([expect.objectContaining({ name: "acmectl", args, code: 0 })]);
    expect(second.live).toEqual(first.live);
    expect(first.misses).toEqual([]);
    expect((await exec(args, c.token, c.cwd)).stderr).toContain(NO_DATA);
    for (const args of [["lookup", "--approve"], ["lookup", "--plugin-approval"], ["lookup", "--deny"], ["lookup", "--mutate"], ["publish"], ["lookup", "--output=/tmp/out.txt"]]) {
      expect(await exec(args, a.token, a.cwd)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(NO_DATA) });
    }
    expect(calls() - before).toBe(1);
    expect(first.misses).toHaveLength(6);
    expect(old.live).toHaveLength(0);
    expect((await one<{ n: number }>(app.db, "select count(*) n from asks"))!.n).toBe(0);
  });

  it.skipIf(!sandboxSupport().ok)("uses the isolated executor's declared login and restores its relative output file", async () => {
    const cache = new LiveCommandCache(new AbortController().signal);
    const view = new TapeReplay([]), a = await arm(view, cache);
    const previous = app.config.agents.ownSandbox.mode;
    const token = process.env.DEMO_REPLAY_TOKEN;
    process.env.DEMO_REPLAY_TOKEN = "示例登录";
    app.config.agents.ownSandbox.mode = "require";
    try {
      expect(await exec(["lookup", "--isolated", "isolated.txt"], a.token, a.cwd)).toMatchObject({ code: 0, stderr: expect.stringContaining("实时查询") });
      expect(readFileSync(join(a.cwd, "isolated.txt"), "utf8")).toBe("示例登录\n");
      expect(view.live).toHaveLength(1);
    } finally {
      app.config.agents.ownSandbox.mode = previous;
      if (token === undefined) delete process.env.DEMO_REPLAY_TOKEN;
      else process.env.DEMO_REPLAY_TOKEN = token;
    }
  });

  it("shows live reads in the persisted question result and summary of a fake ACP evaluation", async () => {
    const profile = { id: "test-arm", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
      env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN: JSON.stringify({ commands: [["lookup", "--zone=new"]] }) }, idleTimeoutMs: 600_000 } as const;
    app.config.agents.profiles = [{ ...profile, args: [...profile.args] }, { ...profile, id: "test-judge", args: [...profile.args], env: { FAKE_MODE: "eval" } }];
    app.config.agents.default = profile.id;
    app.config.agents.roles["eval-judge"] = "test-judge";
    const conversationId = await ensureConversation(app, { spaceId: "personal" });
    const messageId = await addMessage(app, conversationId, "user", "项目 A 的值班是谁？");
    const original = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例问题", input: { conversationId, messageIds: [messageId] } });
    await addMessage(app, conversationId, "assistant", "小王。", original.id);
    await run(app.db, "update messages set created_at = ? where id = ?", timestamp(1), messageId);
    await run(app.db, "update runs set status = 'done', created_at = ?, started_at = ?, finished_at = ?, output = ? where id = ?", timestamp(1), timestamp(1), timestamp(1), '{"answer":"小王。"}', original.id);
    recordCommand(app, original.id, { command: "acmectl", args: ["lookup", "--zone=old"], code: 0, stdout: "小王。", stderr: "" });
    const c = await collectCase(app, original.id, { userId: "owner", by: "owner" });
    const before = calls();
    await startWorker(app);
    const job = await startEval(app, { userId: "owner", caseIds: [c.id], configs: [{ label: "甲" }, { label: "乙" }] });
    expect(await waitForRun(app, job.runId)).toMatchObject({ status: "done" });
    const result = await getEval(app, job.id, "owner");
    expect(result.summary?.configs.map(x => [x.live, x.misses])).toEqual([[1, 0], [1, 0]]);
    expect(summaryLine(result.summary!)).toContain("1 次实时查询");
    expect(result.rows[0].results.A.live).toEqual([expect.objectContaining({ name: "acmectl", code: 0 })]);
    expect(result.rows[0].results.B.live).toEqual(result.rows[0].results.A.live);
    expect((await compareConfigs(app, job.id, "A", "B", "owner")).rows[0].a?.live).toBe(1);
    expect(calls() - before).toBe(1);
  }, 60_000);
});

describe("command gate bypass watch", () => {
  it("does not infer a bypass from blocked or unobserved failures and still checks the next successful call", async () => {
    const app = await testApp();
    try {
      const dir = join(app.home, "guarded");
      mkdirSync(dir);
      writeFileSync(join(dir, "acmectl"), "");
      const id = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例" })).id;
      watchCommandGate(app, id, dir);
      const call = (key: string, status: string, output?: string) =>
        addRunEvent(app, id, "tool", { id: key, kind: "execute", input: { command: "acmectl list" }, status, output });
      const warnings = async () => (await runEvents(app, id)).filter(e => (e.data as { kind?: string }).kind === "command-gate-bypass");
      await call("one", "failed", "[omem] 连不上 omem：connect EPERM 127.0.0.1。命令 acmectl 受命令规则保护，连不上时不执行。");
      await call("two", "failed");
      sawCommandGate(app, id, "acmectl");
      await call("retry", "completed");
      expect(await warnings()).toHaveLength(0);
      await addRunEvent(app, id, "tool", { id: "piped", kind: "execute", input: { command: "acmectl list | head" }, status: "completed" });
      expect(await warnings()).toHaveLength(0);
      await addRunEvent(app, id, "tool", { id: "piped2", kind: "execute", input: { command: "acmectl list | head" }, status: "completed" });
      expect((await warnings())[0]?.data).toMatchObject({ text: expect.stringContaining("末尾的程序成功") });
      expect(await warnings()).toHaveLength(1);
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("does not expect a command that a lookup in the same line did not find", async () => {
    const app = await testApp();
    try {
      const dir = join(app.home, "guarded");
      mkdirSync(dir);
      writeFileSync(join(dir, "acmectl"), "");
      const id = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例" })).id;
      watchCommandGate(app, id, dir);
      const call = (key: string, command: string, output: string) => addRunEvent(app, id, "tool", { id: key, kind: "execute", input: { command }, status: "completed", output });
      const warnings = async () => (await runEvents(app, id)).filter(e => (e.data as { kind?: string }).kind === "command-gate-bypass");
      await call("absent", "which acmectl && acmectl list; echo done", "done");
      await call("quiet", "command -v acmectl >/dev/null && acmectl list || true", "");
      expect(await warnings()).toHaveLength(0);
      // Found, and run without a receipt: the bypass this watch is for.
      await call("found", "which acmectl && acmectl list", "/usr/local/bin/acmectl\nproject-a");
      expect(await warnings()).toHaveLength(1);
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("matches pre-restart approval only for the same run and arguments", async () => {
    const app = await testApp();
    try {
      const dir = join(app.home, "guarded");
      mkdirSync(dir);
      writeFileSync(join(dir, "acmectl"), "");
      for (const mode of ["same", "pipeline", "other-run", "other-args", "two-managed", "changed-input", "reused", "late"]) {
        const id = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例" })).id;
        const tail = mode === "same" ? "" : mode === "two-managed" ? " | acmectl list 'project A'" : " | grep 'a|b' | head";
        const call = { id: "pending", kind: "execute", input: { command: "acmectl list 'project A'" + tail } };
        await addRunEvent(app, id, "tool", { ...call, status: "in_progress" });
        if (mode === "reused") await addRunEvent(app, id, "tool", { ...call, id: "another", status: "in_progress" });
        if (mode === "late") {
          vi.useFakeTimers({ toFake: ["Date"] });
          watchCommandGate(app, id, dir);
          vi.setSystemTime(Date.now() + 1000);
        }
        await audit(app, "owner", "command.allow", "acmectl", { runId: mode === "other-run" ? "another" : id,
          argsHash: digest(["list", mode === "other-args" ? "project B" : "project A"]) });
        watchCommandGate(app, id, dir);
        if (mode === "changed-input") call.input.command += " | tail";
        await addRunEvent(app, id, "tool", { ...call, status: "completed" });
        const warned = async () => (await runEvents(app, id)).some(e => (e.data as { kind?: string }).kind === "command-gate-bypass");
        expect(await warned(), mode).toBe(!["same", "pipeline", "reused"].includes(mode));
        if (mode === "reused") {
          await addRunEvent(app, id, "tool", { ...call, id: "another", status: "completed" });
          expect(await warned()).toBe(true);
        }
      }
    } finally { vi.useRealTimers(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("does not count local git, which the wrapper runs without asking omem; a push it does count", async () => {
    const app = await testApp();
    try {
      const dir = join(app.home, "guarded");
      mkdirSync(dir);
      writeFileSync(join(dir, "git"), "");
      const r = await dbTurn(async () => {
        const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例查询", input: {} });
        await run(app.db, "update runs set status='done' where id=?", r.id);
        return r;
      });
      const stop = watchCommandGate(app, r.id, dir);
      const execute = async (command: unknown, callId: string) => {
        await addRunEvent(app, r.id, "tool", { id: callId, kind: "execute", status: "in_progress", input: { command } });
        await addRunEvent(app, r.id, "tool", { id: callId, status: "completed" });
      };
      const warnings = async () => (await runEvents(app, r.id)).filter(e => e.type === "status" && (e.data as { kind?: string }).kind === "command-gate-bypass");
      await execute("git worktree list && git -C repo status --short", "local");
      await execute(["git", "log", "-1"], "argv");
      await execute(["bash", "-lc", "git diff HEAD"], "login");
      expect(await warnings()).toHaveLength(0);
      await execute("git -C repo push origin main", "remote");
      expect(await warnings()).toEqual([expect.objectContaining({ data: expect.objectContaining({ commands: ["git"] }) })]);
      stop();
    } finally {
      app.db.close();
      rmSync(app.home, { recursive: true, force: true });
    }
  });
});

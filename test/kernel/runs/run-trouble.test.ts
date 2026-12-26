import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { all, dbTurn, run } from "../../../src/core/db.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credentials.ts";
import { credentialOutcome } from "../../../src/kernel/agent/credentials/credential-outcome.ts";
import { addRunEvent, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { flushTroubles, markSandboxedRun, sandboxTrouble, troubleSignature, undeclaredDenial, unmarkSandboxedRun } from "../../../src/kernel/agent/run/run-trouble.ts";
import { testApp } from "../../helpers.ts";

const failed = (output: string, title = "sh -c true") => ({ type: "tool", id: "t1", title, status: "failed", output });

it("blanks out what differs between runs, so one problem reads the same everywhere", () => {
  const a = troubleSignature("bwrap: Can't mkdir parents for /home/me/.omem/sandbox/tmp/6564b74083503f2e/files/codex-daemon-1001: Read-only file system", "/home/me");
  const b = troubleSignature("bwrap: Can't mkdir parents for /home/me/.omem/sandbox/tmp/0c7c6542cc626ea0/files/codex-daemon-1001: Read-only file system", "/home/me");
  expect(a).toBe(b);
  expect(a).toBe("bwrap: Can't mkdir parents for ~/.omem/sandbox/tmp/<id>/files/codex-daemon-N: Read-only file system");
  expect(troubleSignature("turn-572JKm in r0mx3qfmvm8b56e86bf2")).toBe("turn-* in <run>");
});

it("tells omem's own sandbox from the backend's, and reads an error quoted inside a status", () => {
  const line = "bwrap: Can't mkdir parents for /x/files/codex-daemon-1001: Read-only file system";
  expect(sandboxTrouble("r1", "tool", failed(line))).toMatchObject({ area: "backend-sandbox", line });
  markSandboxedRun("r1");
  try {
    expect(sandboxTrouble("r1", "tool", failed(line))?.area).toBe("sandbox");
    expect(sandboxTrouble("r1", "tool", { ...failed(line), status: "completed" })).toBeNull();
    expect(sandboxTrouble("r1", "status", { text: "自动选中的 AI 不可用（后端报错：bwrap: Can't make overlay mount on /newroot/home with options x），改用 B" })?.line)
      .toBe("bwrap: Can't make overlay mount on /newroot/home with options x");
    expect(sandboxTrouble("r1", "tool", failed('  args: ["--bind"], bwrap: "/bin/echo" });'))).toBeNull();
    expect(sandboxTrouble("r1", "status", { text: "HOME 只读：本轮使用受限身份。在 omem 沙箱里。" })).toBeNull();
    expect(sandboxTrouble("r1", "tool", failed("npm error code EROFS"))?.line).toBe("npm error code EROFS");
    // omem's own words after a quoted error belong to the notice, not to the error: one problem, one signature.
    const error = "bwrap: execvp /data/home/me/.local/bin/tool: No such file or directory";
    const quoted = sandboxTrouble("r1", "status", { text: `omem 记下了一个例子：tool 输出“${error}”是没有权限，以后直接认出` });
    expect(quoted?.line).toBe(error);
    expect(quoted?.signature).toBe(sandboxTrouble("r1", "tool", failed(error))?.signature);
  } finally { unmarkSandboxedRun("r1"); }
});

it("reads a refusal the plugin did not declare, and leaves other failures alone", () => {
  expect(undeclaredDenial("sample-cli", ["log", "query"], '获取失败\n错误: {"role":"x"} (errno=401, logid=20261201205938)')).toMatchObject({ area: "access", signature: "access:sample-cli log query" });
  expect(undeclaredDenial("sample-cli", ["get"], '{"error":{"message":"HTTP 403\\nJSON preview"}}')?.area).toBe("access");
  expect(undeclaredDenial("sample-cli", ["get"], "Error: permission denied, please apply")?.area).toBe("access");
  // The same subcommand on another service or file is the same problem: one notice.
  expect(undeclaredDenial("sample-cli", ["config", "list", "demo.service.one"], "API error: Unauthorized")).toMatchObject({ signature: "access:sample-cli config list", command: "sample-cli config list demo.service.one" });
  expect(undeclaredDenial("sample-cli", ["get"], "timeout after 403 ms; logid 2026120140112")).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], "connection reset")).toBeNull();
  // omem's own notice from a nested command lists "没有权限" among the reasons to report: not the command's refusal.
  const notice = "[omem] 这条命令失败了。输出如果说的是没登录、登录过期、没有权限……这一轮里 inner-cli 再失败不再提示。";
  expect(undeclaredDenial("sample-cli", ["get"], `[omem] 命令 inner-cli 嵌套 3 层，不执行。\n${notice}`)).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], JSON.stringify({ error: { message: "inner-cli failed", stderr: `${notice}\n` } }))).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], `${notice}\nError: permission denied`)?.line).toBe("Error: permission denied");
});

it("only an error line counts: source and prose that mention one, and the agent's own account of it, do not", () => {
  const read = (output: string) => sandboxTrouble("r1", "tool", failed(output))?.line ?? null;
  expect(read("mkdir: cannot create directory '/home/me/.cache': Read-only file system")).toContain("Read-only file system");
  expect(read("Error: EROFS: read-only file system, mkdir '/home/me/.cache'")).toContain("EROFS");
  expect(read("OSError: [Errno 30] Read-only file system: '/home/me/.cache'")).toContain("Errno 30");
  expect(read("open /home/me/.cache/x: read-only file system")).toContain("read-only file system");
  expect(read('src/x.ts:12: if (e.code === "EROFS") return;')).toBeNull();
  expect(read("Mounts the Read-only file system before the tests")).toBeNull();
  // A program that says it goes on without something failed for another reason.
  expect(read("WARNING: proceeding, even though we could not update PATH: Read-only file system (os error 30)\nlogin timed out")).toBeNull();
  expect(read("Warning: failed to open login log file /home/me/x.log: Read-only file system (os error 30)")).toBeNull();
  expect(read("WARNING: proceeding: Read-only file system\nError: open /home/me/x: Read-only file system")).toBe("Error: open /home/me/x: Read-only file system");
  expect(sandboxTrouble("r1", "status", { text: "Agent 报告 npm 被沙箱挡住：npm error code EROFS", commandTrouble: { program: "npm" } })).toBeNull();
});

it("a login that ran out is not reported as a permission no plugin declared", () => {
  expect(undeclaredDenial("sample-cli", ["get"], "401 Unauthorized: JWT expired at 12:00")).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], "code=401 登录已过期，请重新登录")).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], "401 Unauthorized: token expired\nError: permission denied for project-a")?.line).toBe("Error: permission denied for project-a");
});

it("a step the run got past by itself is kept as an incident and not sent; one it did not is", async () => {
  const app = await testApp();
  try {
    const start = async () => (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
    const sent = () => all<{ body: string }>(app.db, "select body from notifications where title like '%沙箱%'");
    const erofs = (path: string) => "npm error code EROFS\nnpm error path " + path;
    const healed = await start();
    markSandboxedRun(healed);
    await addRunEvent(app, healed, "tool", { ...failed(erofs("/a"), "cd web && npm ci 2>&1 | tail -20"), id: "one" });
    await addRunEvent(app, healed, "tool", { type: "tool", id: "two", title: "npm --version", status: "completed", output: "11" });
    await addRunEvent(app, healed, "tool", { type: "tool", id: "three", title: "npm_config_cache=/tmp/npm npm --cache /tmp/npm ci", status: "completed", output: "ok" });
    await flushTroubles(app);
    expect(await sent()).toHaveLength(0);
    expect(await all(app.db, "select code from incidents where area = 'sandbox'")).toHaveLength(1);
    const stuck = await start();
    markSandboxedRun(stuck);
    await addRunEvent(app, stuck, "tool", { ...failed(erofs("/b"), "npm ci"), id: "one" });
    await addRunEvent(app, stuck, "tool", { type: "tool", id: "two", title: "npm --version", status: "completed", output: "11" });
    await flushTroubles(app);
    expect(await sent()).toHaveLength(1);
    expect((await sent())[0]!.body).toContain(stuck);
    expect((await sent())[0]!.body).not.toContain(healed);
    for (const r of [healed, stuck]) unmarkSandboxedRun(r);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("while the run goes on, the owner is told only after it had time to get past the error", async () => {
  const app = await testApp();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
    await run(app.db, "update runs set status = 'running' where id = ?", runId);
    const sent = async () => (await all(app.db, "select 1 from notifications where title like '%沙箱%'")).length;
    await addRunEvent(app, runId, "tool", failed("npm error code EROFS", "npm ci"));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await dbTurn(sent)).toBe(0);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(await dbTurn(sent)).toBe(1);
  } finally { vi.useRealTimers(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("folds the same problem across runs into one notification, once per run", async () => {
  const app = await testApp();
  try {
    const runs = await seqMap([0, 1], async () => (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id);
    for (const r of runs) markSandboxedRun(r);
    const line = (h: string) => `bwrap: Can't mkdir parents for /data/sandbox/tmp/${h}/files/codex-daemon-1001: Read-only file system`;
    await addRunEvent(app, runs[0]!, "tool", failed(line("aaaaaaaaaaaa")));
    await addRunEvent(app, runs[0]!, "tool", failed(line("aaaaaaaaaaaa")));
    await addRunEvent(app, runs[1]!, "tool", failed(line("bbbbbbbbbbbb")));
    await addRunEvent(app, runs[1]!, "tool", failed("ordinary failure"));
    await flushTroubles(app);
    const sent = await all<{ title: string; body: string; link: string }>(app.db, "select title, body, link from notifications where title like '%沙箱%'");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe("omem 沙箱里的命令出错");
    expect(sent[0]!.body).toContain(`#/runs/${runs[0]}`);
    expect(sent[0]!.body).toContain(`#/runs/${runs[1]}`);
    expect(sent[0]!.link).toBe(`#/runs/${runs[1]}`);
    // Later in the day: the same notification is brought up to date instead of a new ping.
    const third = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
    markSandboxedRun(third);
    await addRunEvent(app, third, "tool", failed(line("cccccccccccc")));
    await flushTroubles(app);
    const live = await all<{ title: string }>(app.db, "select title from notifications where title like '%沙箱%' and json_extract(context,'$.replacedBy') is null");
    expect(live).toHaveLength(1);
    expect(live[0]!.title).toContain("第 2 次通知");
    for (const r of [...runs, third]) unmarkSandboxedRun(r);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("a credential command refused in words its plugin did not declare is told to the owner", async () => {
  const app = await testApp();
  const drop = await registerCredential("fixture", { id: "login", name: "示例凭据",
    provides: { commands: [{ name: "sample-cli", outcomes: { denied: [{ json: "$.status", equals: 403 }] } }] },
    async login() { return { user: "sample" }; } }, () => ({}), app);
  try {
    const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
    await credentialOutcome(app, "owner", runId, { command: "sample-cli", args: ["log", "query", "--id", "7"], code: 1, output: "错误: {\"role\":\"r\"} (errno=401)" }, false);
    await credentialOutcome(app, "owner", runId, { command: "sample-cli", args: ["show"], code: 1, output: JSON.stringify({ status: 403 }) }, false);
    await flushTroubles(app);
    const sent = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '%没权限%'");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("sample-cli log query");
  } finally { drop(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

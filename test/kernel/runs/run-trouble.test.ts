import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { all } from "../../../src/core/db.ts";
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
  expect(undeclaredDenial("sample-cli", ["get"], "timeout after 403 ms; logid 2026120140112")).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], "connection reset")).toBeNull();
  // omem's own notice from a nested command lists "没有权限" among the reasons to report: not the command's refusal.
  const notice = "[omem] 这条命令失败了。输出如果说的是没登录、登录过期、没有权限……这一轮里 inner-cli 再失败不再提示。";
  expect(undeclaredDenial("sample-cli", ["get"], `[omem] 命令 inner-cli 嵌套 3 层，不执行。\n${notice}`)).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], JSON.stringify({ error: { message: "inner-cli failed", stderr: `${notice}\n` } }))).toBeNull();
  expect(undeclaredDenial("sample-cli", ["get"], `${notice}\nError: permission denied`)?.line).toBe("Error: permission denied");
});

it("folds the same problem across runs into one notification, once per run", () => {
  const app = testApp();
  try {
    const runs = [0, 1].map(() => createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} }).id);
    for (const r of runs) markSandboxedRun(r);
    const line = (h: string) => `bwrap: Can't mkdir parents for /data/sandbox/tmp/${h}/files/codex-daemon-1001: Read-only file system`;
    addRunEvent(app, runs[0]!, "tool", failed(line("aaaaaaaaaaaa")));
    addRunEvent(app, runs[0]!, "tool", failed(line("aaaaaaaaaaaa")));
    addRunEvent(app, runs[1]!, "tool", failed(line("bbbbbbbbbbbb")));
    addRunEvent(app, runs[1]!, "tool", failed("ordinary failure"));
    flushTroubles(app);
    const sent = all<{ title: string; body: string; link: string }>(app.db, "select title, body, link from notifications where title like '%沙箱%'");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.title).toBe("omem 沙箱里的命令出错");
    expect(sent[0]!.body).toContain(`#/runs/${runs[0]}`);
    expect(sent[0]!.body).toContain(`#/runs/${runs[1]}`);
    expect(sent[0]!.link).toBe(`#/runs/${runs[1]}`);
    // Later in the day: the same notification is brought up to date instead of a new ping.
    const third = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} }).id;
    markSandboxedRun(third);
    addRunEvent(app, third, "tool", failed(line("cccccccccccc")));
    flushTroubles(app);
    const live = all<{ title: string }>(app.db, "select title from notifications where title like '%沙箱%' and json_extract(context,'$.replacedBy') is null");
    expect(live).toHaveLength(1);
    expect(live[0]!.title).toContain("第 2 次通知");
    for (const r of [...runs, third]) unmarkSandboxedRun(r);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("a credential command refused in words its plugin did not declare is told to the owner", async () => {
  const app = testApp();
  const drop = registerCredential("fixture", { id: "login", name: "示例凭据",
    provides: { commands: [{ name: "sample-cli", outcomes: { denied: [{ json: "$.status", equals: 403 }] } }] },
    async login() { return { user: "sample" }; } }, () => ({}), app);
  try {
    const runId = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} }).id;
    await credentialOutcome(app, "owner", runId, { command: "sample-cli", args: ["log", "query", "--id", "7"], code: 1, output: "错误: {\"role\":\"r\"} (errno=401)" }, false);
    await credentialOutcome(app, "owner", runId, { command: "sample-cli", args: ["show"], code: 1, output: JSON.stringify({ status: 403 }) }, false);
    flushTroubles(app);
    const sent = all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '%没权限%'");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("sample-cli log query");
  } finally { drop(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

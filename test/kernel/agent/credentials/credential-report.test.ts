import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialCommand, CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir, gatePaths } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { knownAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialHold, registerCredential, setCredentialSharing, stopCredentialLogins } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialWaits } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { credentialCommand, credentialOutcome, executedCommands } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { beginCommandTurn, callTool, issueToolToken, revokeToolToken, toolContextForToken, trackCommandTurns } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

// A company command line in the shape of the case that started this: plain-text errors, a JSON preview spread
// over several lines under a status line, an apply link in a field no declaration names.
const name = "sample-cli", kind = "fixture:account", url = "https://apply.example.test/flow?id=42";
const read = ["show", "--item", "a-1"], write = ["edit", "--project", "sample"];
const deniedText = `✗ HTTP 400\n{\n  "code": 40003,\n  "msg": "no permission",\n  "approval_url": "${url}"\n}\n`;
const loginText = "✗ 缺少 sample browser session，请先执行：sample-cli auth login --session --auto\n";
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, ownerHome: string, drop: () => void;
const verify = vi.fn<NonNullable<CredentialDef["precheck"]>>();
const waitingLogin: CredentialDef["login"] = (ctx, show) => {
  show({ url: "https://example.test/login" });
  return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
};

beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "credential-report-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = await testApp();
  await createUser(app, { id: "reader", name: "用户" });
  mkdirSync(accountHome(app, "reader"), { recursive: true });
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('reader',?,'logged-in',?)", kind, JSON.stringify({ scope: "self" }));
  runId = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "示例", input: {} })).id;
  token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
  verify.mockReset().mockResolvedValue({ allowed: true, verifiedRead: true });
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"],
      resource: [{ key: "project:{option.project}", match: {} }], outcomes: { denied: [{ json: "$.code", equals: "DENIED" }], applyUrl: "$.url" } }] },
  }, () => ({}), app);
  commandGateDir(app);
  // The owner's login answers whatever it is asked.
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  const win = process.platform === "win32", program = win ? name + ".cjs" : name;
  writeFileSync(join(bin, program), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const login = path.join(process.env.HOME, ".sample", "fixture-account");
if (process.env.FAIL_TEXT) { process.stderr.write(process.env.FAIL_TEXT); process.exit(1); }
console.log(JSON.stringify({ args: process.argv.slice(2), login: fs.existsSync(login) ? fs.readFileSync(login, "utf8") : null }));
`, { mode: 0o755 });
  if (win) writeFileSync(join(bin, name + ".cmd"), `@node "%~dp0\\${program}" %*\r\n`);
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  stopCredentialLogins(); await revokeToolToken(token); drop(); vi.unstubAllEnvs();
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});

/** What the command wrapper sends when a command it ran on the member's own login ends. */
async function outcome(args: string[], code: number, output: string, auth = token, streams?: { stdout: string; stderr: string }) {
  const r = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + auth },
    payload: { command: name, args, code, output, ...streams } });
  return r.json();
}
async function report(args: string[], extra: Record<string, unknown>, auth = token) {
  const ctx = (await toolContextForToken(app, auth))!;
  return callTool(ctx, "report_command_trouble", { command: name, args, why: "输出写着 no permission", ...extra });
}
const notes = () => all<{ title: string; body: string }>(app.db, "select title, body from notifications where user_id = 'reader' order by at, rowid");

it("成员的只读命令输出纯文本的没权限：提示可以报告；报告后按兜底用本人的登录重查并把结果交回，不另发申请链接", async () => {
  app.config.credentials.ownerFallback = true;
  const failed = await outcome(read, 1, deniedText);
  expect(failed.reason).toBe("failed");
  expect(failed.notice).toContain("report_command_trouble");
  const out = await report(read, { kind: "denied", apply_url: url });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("申请链接：" + url);
  expect(out.text).toContain("这次用主人的示例账号运行");
  expect(out.text).toContain("sample-owner");
  expect(await notes()).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action = 'credentials.command'")).toHaveLength(1);
  expect(await all(app.db, "select 1 from run_events where run_id = ? and data like '%Agent 报告%没有权限%'", runId)).toHaveLength(1);
  // The newest run of the same command is now the owner's, which answered.
  expect((await report(read, { kind: "denied" })).text).toContain("成功");
});

it("经命令垫片运行的命令以纯文本报错：垫片在输出末尾加一行 [omem] 说明可以报告，报告认得这次执行", async () => {
  const p = spawn(process.execPath, [gatePaths(app.home).script, name, ...read], { env: { ...process.env, FAIL_TEXT: loginText, OMEM_URL: app.baseUrl, OMEM_TOKEN: token } });
  let err = "";
  p.stderr.on("data", (d) => err += d);
  const code = await new Promise((resolve) => p.once("close", resolve));
  expect(code).toBe(1);
  expect(err).toContain(loginText);
  expect(err).toMatch(/\[omem\] 这条命令失败了。.*report_command_trouble/);
  const out = await report(read, { kind: "no_login", why: "输出写着缺少 browser session" });
  expect(out.isError, out.text).toBe(false);
  expect((await credentialHold(app, "reader", kind)).state).toBe("expired");
});

it("能定位资源时记下没权限和申请链接，按出借设置预检本人后用他的登录重查", async () => {
  const args = ["show", "--project", "sample"];
  await outcome(args, 1, deniedText);
  const out = await report(args, { kind: "denied", apply_url: url });
  expect(out.isError, out.text).toBe(false);
  expect(await knownAccess(app, kind, "project:sample", "reader")).toMatchObject({ allowed: 0, apply_url: url });
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { resource: "project:sample", user: "owner", command: { name, args } });
  expect(out.text).toContain("sample-owner");
});

it("输出里没有的链接不采用；没运行过、成功了、已被插件认出的执行都不能报告；访客不能用", async () => {
  await outcome(["show", "--project", "sample"], 1, deniedText);
  const made = "https://elsewhere.example.test/apply";
  const out = await report(["show", "--project", "sample"], { kind: "denied", apply_url: made });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("没有采用");
  expect(out.text).not.toContain(made);
  expect((await knownAccess(app, kind, "project:sample", "reader"))?.apply_url).toBeNull();
  // A miss lists short references without copying any prior arguments.
  const none = await report(["show", "--project", "other"], { kind: "denied" });
  expect(none.isError).toBe(true);
  expect(none.text).toContain("omem 没看到这条命令的执行");
  expect(none.text).toContain("最近运行过的");
  expect(none.text).toContain("execution_id=");
  expect(none.text).not.toContain("show --project sample");
  await outcome(read, 0, "{\"ok\":true}");
  expect((await report(read, { kind: "denied" })).text).toContain("成功");
  // The plugin's own patterns still decide first, and that execution is already handled.
  const declared = await outcome(write, 7, JSON.stringify({ code: "DENIED", url }));
  expect(declared).toMatchObject({ reason: "denied", applyUrl: url });
  expect((await report(write, { kind: "denied" })).text).toContain("已经按插件的判断处理");
  const guest = issueToolToken({ actor: "agent", role: "guest", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
  try {
    await outcome(["show", "--project", "x"], 1, deniedText);
    const refused = await report(["show", "--project", "x"], { kind: "denied" }, guest);
    expect(refused.isError).toBe(true);
  } finally { await revokeToolToken(guest); }
});

it("报告没登录：标成过期；对话里的运行由 omem 替他发起登录，授权后接着做", async () => {
  const thread = await createThread(app, { spaceId: "personal-reader", channel: "web", userId: "reader" });
  const chat = (await createRun(app, { kind: "ask", spaceId: "personal-reader", title: "查一下", input: { conversationId: thread.id }, userId: "reader" })).id;
  const talk = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId: chat, spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
  try {
    expect((await outcome(write, 1, loginText, talk)).notice).toContain("report_command_trouble");
    expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
    const out = await report(write, { kind: "no_login", why: "输出写着缺少 browser session，请先登录" }, talk);
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("已按没登录处理");
    expect(out.text).toContain("授权完成后这段对话会自动接着做");
    expect(await credentialWaits(app, "reader", kind)).toHaveLength(1);
    // The login omem started for him: the card carries the official link.
    await vi.waitFor(async () => expect(await all(app.db, "select 1 from notifications where user_id = 'reader' and link = 'https://example.test/login'")).toHaveLength(1));
  } finally { await revokeToolToken(talk); }
});

it("报告登录过期：没有对话的运行只提醒，不替他发起登录", async () => {
  await outcome(read, 1, "✗ session expired, run: sample-cli auth login\n");
  const out = await report(read, { kind: "expired", why: "输出写着 session expired" });
  expect(out.text).toContain("已按登录过期处理");
  expect((await credentialHold(app, "reader", kind)).state).toBe("expired");
  expect(await credentialWaits(app, "reader", kind)).toHaveLength(0);
  expect((await notes()).map((n) => n.title)).toEqual(["示例账号 登录过期了"]);
});

it("只有 Agent 说登录过期、插件的登录检查说有效：不标过期、不发登录通知，告诉 Agent 失败另有原因", async () => {
  const check = vi.fn(async () => ({ state: "ok" as const, user: "reader@example.test" }));
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, precheck: verify, check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"],
      resource: [{ key: "project:{option.project}", match: {} }], outcomes: { denied: [{ json: "$.code", equals: "DENIED" }], applyUrl: "$.url" } }] },
  }, () => ({}), app);
  // A tool's own cached token lapsed; the account's login is fine.
  await outcome(read, 1, "✗ token invalid for codebase, please re-run auth\n");
  const out = await report(read, { kind: "expired", why: "输出写着 token invalid" });
  expect(check).toHaveBeenCalledTimes(1);
  expect(out.text).toContain("刚检查过登录，是有效的");
  expect(out.text).toContain("不是登录过期");
  expect(out.text).not.toContain("已按登录过期处理");
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await notes()).toEqual([]);
  // The check saying it is gone: handled as reported.
  check.mockResolvedValueOnce({ state: "expired" } as never);
  await outcome(read, 1, "✗ session expired, run: sample-cli auth login\n");
  expect((await report(read, { kind: "expired", why: "输出写着 session expired" })).text).toContain("已按登录过期处理");
  expect((await credentialHold(app, "reader", kind)).state).toBe("expired");
});

it("成员报告登录过期但复查异常：不把旧缓存当新结论，不发通知，不用别人的登录重查", async () => {
  app.config.credentials.ownerFallback = true;
  const check = vi.fn<NonNullable<CredentialDef["check"]>>(async () => { throw new Error("probe offline"); });
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }] }] } }, () => ({}), app);
  await outcome(read, 1, "token invalid for this endpoint");
  const out = await report(read, { kind: "expired" });
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0]![0].home).toBe(accountHome(app, "reader"));
  expect(out.isError).toBe(false);
  expect(out.text).not.toMatch(/已按登录过期处理|是有效的|重查的结果/);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await credentialWaits(app, "reader", kind)).toHaveLength(0);
  expect(await notes()).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action = 'credentials.command'")).toHaveLength(0);
});

it("成员的短期令牌被命令拒绝，优先续签而不是以登录检查或通知替代续签", async () => {
  const check = vi.fn<NonNullable<CredentialDef["check"]>>(async () => ({ state: "ok" }));
  const refresh = vi.fn<NonNullable<CredentialDef["refresh"]>>(async () => ({ expiresAt: Date.now() + 86_400_000 }));
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, check, refresh,
    provides: { commands: [{ name, outcomes: { expired: [{ json: "$.status", equals: 401 }] } }] } }, () => ({}), app);
  const refused = await outcome(read, 1, '{"status":401}');
  expect(refused.reason).toBe("expired");
  expect(refused.notice).toContain("自动续签");
  expect(await credentialHold(app, "reader", kind)).toMatchObject({ state: "logged-in", error: expect.stringContaining("正在重试续签") });
  expect(check).not.toHaveBeenCalled();
  expect(await notes()).toEqual([]);
});

it("凭据写入失败只检查本次命令用过的本人凭据，不靠报告发起登录或授权", async () => {
  const check = vi.fn(async () => ({ state: "ok" as const }));
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, check,
    provides: { commands: [{ name, state: [".sample"] }] } }, () => ({}), app);
  const failure = { kind: "sandbox", target: "~/.sample/.credentials.293874.tmp", access: "write", why: "刷新凭据失败" };
  expect((await report(read, failure)).text).toContain("凭据插件");
  await outcome(read, 1, "read-only file system");
  await report(read, failure);
  expect(check).not.toHaveBeenCalled();
  await outcome(read, 1, "refresh token failed: read-only file system");
  expect((await report(read, failure)).text).toContain("凭据插件检查通过");
  expect(check).toHaveBeenCalledTimes(1);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
});

it("写命令报告没权限：不自动重跑；原样再跑同一条命令时请本人在卡片上批准", async () => {
  app.config.credentials.ownerFallback = true;
  await outcome(write, 1, deniedText);
  const out = await report(write, { kind: "denied", apply_url: url });
  expect(out.text).toContain("原样再运行同一条命令");
  expect(out.text).toContain("没有自动重查");
  // One report per execution.
  expect((await report(write, { kind: "denied" })).text).toContain("已经报告过了");
  const pending = server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, cwd: app.home, credentialExecution: true } });
  let card: Awaited<ReturnType<typeof listAsks>>[number] | undefined;
  await vi.waitFor(async () => { card = (await listAsks(app, { userId: "owner", status: "pending" }))[0]; expect(card?.handler).toBe("credential-owner-write"); });
  await answerAsk(app, card!.id, { by: "owner", choice: 1 });
  expect((await pending).json()).toMatchObject({ decision: "deny" });
});

it("Agent 后端在两轮之间自己跑的登记命令：不提供登录、不判结果，也不叫人登录", async () => {
  trackCommandTurns(token);
  const gate = await server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: read, cwd: app.home, credentialExecution: true } });
  expect(gate.json()).toMatchObject({ decision: "deny" });
  expect(gate.json().message).toContain("两轮之间");
  expect(await outcome(read, 1, "✗ session expired, run: sample-cli auth login\n")).toEqual({});
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await notes()).toEqual([]);
  // Inside a turn the same command is the agent's work again.
  const end = beginCommandTurn(token)!;
  try {
    await outcome(read, 1, "✗ session expired, run: sample-cli auth login\n");
    expect((await report(read, { kind: "expired", why: "输出写着 session expired" })).text).toContain("已按登录过期处理");
  } finally { end(); }
});

/** The fixture again, its command also judged by the plugin's own code (`outcome`). */
async function withHook(hook: NonNullable<CredentialCommand["outcome"]>, describe?: CredentialCommand["describe"]) {
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], outcome: hook, describe,
      resource: [{ key: "project:{option.project}", match: {} }], outcomes: { denied: [{ json: "$.code", equals: "DENIED" }],
        expired: [{ json: "$.code", equals: "SESSION_OLD" }], applyUrl: "$.url" } }] },
  }, () => ({}), app);
}

it("动态只读收到普通拒绝后可以补报，必须由原插件复判并核验完整命令", async () => {
  const resource = "project:sample";
  const hook = vi.fn<NonNullable<CredentialCommand["outcome"]>>(call => call.reported ? { reason: "denied" } : null);
  await withHook(hook, () => ({ op: "sample.inspect", effect: "read", dynamic: true, resource }));
  const failed = await outcome(read, 7, "Error: Access denied");
  expect(failed.notice).toContain("没有这个资源的权限");
  expect(failed.notice).toContain("report_command_trouble");
  expect(failed.retryUnknown || failed.retryDenied).toBeFalsy();
  expect(await knownAccess(app, kind, resource, "reader")).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
  const execution_id = /execution_id=([\da-f]{16})/.exec(failed.notice)![1];
  const out = await report(read, { kind: "denied", execution_id, args: undefined });
  expect(out.text).toContain("sample-owner");
  expect(hook.mock.calls.map(([c]) => [c.holder, c.reported?.kind])).toEqual([["reader", undefined], ["reader", "denied"], ["owner", undefined]]);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { resource, user: "owner", command: { name, args: read } });
  expect((await report(read, { kind: "denied", execution_id })).isError).toBe(true);
  expect(verify).toHaveBeenCalledTimes(1);
});

it.each([true, false])("动态只读补报借未开放的登录仍由持有人只决定这一次（批准 %s）", async approved => {
  const resource = "project:sample";
  await withHook(call => call.reported ? { reason: "denied" } : null,
    () => ({ op: "sample.inspect", dynamic: true, effect: "read", resource }));
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  await outcome(read, 7, "Error: Access denied");
  expect(await listAsks(app, {})).toHaveLength(0);
  const pending = report(read, { kind: "denied" });
  const card = await vi.waitFor(async () => {
    const [ask] = await listAsks(app, { userId: "owner", status: "pending" });
    expect(ask?.handler).toBe("credential-confirm");
    return ask;
  });
  expect(card.question).toContain(resource);
  expect(card).toMatchObject({ kind: "approval", options: [] });
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user, req.command?.args])).toEqual([["reader", "owner", read]]);
  await answerAsk(app, card.id, { by: "owner", approved });
  expect((await pending).text.includes("sample-owner")).toBe(approved);
  expect(verify).toHaveBeenCalledTimes(approved ? 2 : 1);
  if (approved) expect(verify.mock.calls[1][0].userId).toBe("owner");
  expect(await all(app.db, "select 1 from credential_run_grants")).toHaveLength(0);
});

it("动态只读补报不能改判登录、换资源、跳过插件或覆盖冲突诊断", async () => {
  const resource = "project:sample", denied = "Error: Access denied";
  const blocked = ["禁借", "写入", "缺预检", "缺钩子", "诊断冲突"];
  for (const mode of ["无结论", "插件改判", "资源不符", "操作变化", "复判时变化", "换插件", "改报过期", ...blocked]) {
    let changed = false;
    const hook = vi.fn<NonNullable<CredentialCommand["outcome"]>>(call => {
      if (!call.reported || mode === "无结论") return null;
      if (mode === "插件改判") return { reason: "expired" };
      if (mode === "复判时变化") changed = true;
      return { reason: "denied", resource: mode === "资源不符" ? "project:other" : resource };
    });
    const describe: NonNullable<CredentialCommand["describe"]> = () => mode === "写入"
      ? { op: "sample.modify", dynamic: true, effect: "write" }
      : { op: changed ? "another.query" : "sample.inspect", dynamic: true, effect: "read", resource, lendable: mode !== "禁借" };
    await withHook(hook, describe);
    if (mode === "缺预检") credentialCommand(name, read)!.method.precheck = undefined;
    if (mode === "缺钩子") credentialCommand(name, read)!.command.outcome = undefined;
    const failure = await outcome(read, 7, mode === "诊断冲突" ? '{"error":{"code":"AccessDenied"}}\nHTTP 401' : denied);
    if (mode === "操作变化") changed = true;
    if (mode === "换插件") await withHook(hook, describe);
    const out = await report(read, { kind: mode === "改报过期" ? "expired" : "denied" });
    expect(out.text, mode).not.toContain("sample-owner");
    expect((await credentialHold(app, "reader", kind)).state, mode).toBe("logged-in");
    expect(await knownAccess(app, kind, resource, "reader"), mode).toBeUndefined();
    expect(verify, mode).not.toHaveBeenCalled();
    if (blocked.includes(mode)) expect(failure.notice, mode).not.toContain("report_command_trouble");
  }
  expect(await listAsks(app, {})).toHaveLength(0);
});

it("插件的 outcome 认出纯文字的没权限：和声明认出的一样记下没权限和申请链接、按出借设置重查，不用 Agent 报告", async () => {
  const hook = vi.fn<NonNullable<CredentialCommand["outcome"]>>((call) =>
    /no permission/.test(call.output) ? { reason: "denied", applyUrl: /"approval_url": "([^"]+)"/.exec(call.output)?.[1] } : null);
  await withHook(hook);
  const args = ["show", "--project", "sample"];
  const failed = await outcome(args, 1, deniedText);
  expect(failed).toMatchObject({ reason: "denied", applyUrl: url });
  expect(!!failed.retryDenied).toBe(app.config.credentials.lending !== "off");
  expect(hook).toHaveBeenCalledWith(expect.objectContaining({ command: name, argv: args, code: 1, holder: "reader", member: "reader", output: deniedText }), expect.anything());
  expect(await knownAccess(app, kind, "project:sample", "reader")).toMatchObject({ allowed: 0, apply_url: url });
  expect((await report(args, { kind: "denied" })).text).toContain("已经按插件的判断处理");
});

it("插件的 outcome 和声明的 outcomes 都有答案时听插件的；插件没意见时声明照旧", async () => {
  await withHook((call) => call.code === 7 ? { reason: "ok" } : null);
  expect(await outcome(write, 7, JSON.stringify({ code: "DENIED", url }))).toEqual({});
  expect(await outcome(write, 3, JSON.stringify({ code: "DENIED", url }))).toMatchObject({ reason: "denied", applyUrl: url });
  const query = ["show", "--project", "sample"];
  const refused = JSON.stringify({ code: "DENIED", url });
  for (const output of ["Loading...\n  " + refused, "[2026-01-01 09:05:06] ERROR: " + refused]) {
    expect(await outcome(query, 0, output), output).toMatchObject({ reason: "denied", applyUrl: url, retryDenied: true });
    expect(await knownAccess(app, kind, "project:sample", "reader")).toMatchObject({ allowed: 0 });
  }
  for (const output of ["# 示例\n  " + refused, "Loading...\n  [\n    " + refused + "\n  ]", refused + "\n  {",
    "[2026-01-01 09:05:06] ERROR: " + refused + "\nend of log"]) {
    const result = await outcome(query, 1, output);
    expect(result.reason, output).not.toBe("denied");
    expect(result.retryDenied, output).toBeUndefined();
  }
  // A sample or discarded frame cannot turn a prior denial into evidence of access.
  for (const output of ["  # 示例\n  " + refused, "# Loading items\n" + refused, refused + "\n  {", refused + "\nend of report", '{"code":"SESSION_OLD"}',
    '用法：查询\n{"ok":false,"error":{"code":"NoPermission"}}']) {
    expect(await outcome(query, 0, output), output).toEqual({});
    expect(await knownAccess(app, kind, "project:sample", "reader"), output).toMatchObject({ allowed: 0 });
  }
  for (const [project, code, output] of [
    ["text", 0, "正文提到权限不足"], ["help", 0, "# 使用帮助\n返回权限说明"], ["rows", 0, "[" + refused + "]"],
    ["data", 0, '{"ok":true,"data":{"code":"DENIED"}}'], ["hook", 7, "# 示例\n" + refused],
  ] as const) {
    expect(await outcome(["show", "--project", project], code, output), output).toEqual({});
    expect(await knownAccess(app, kind, "project:" + project, "reader"), output).toMatchObject({ allowed: 1 });
  }
  // A hook that throws is no opinion.
  await withHook(() => { throw new Error("坏了"); });
  expect(await outcome(write, 3, JSON.stringify({ code: "DENIED", url }))).toMatchObject({ reason: "denied", applyUrl: url });
});

it("插件能直接说明命令失败的原因，保留有效登录，借用时不转发出借人的诊断", async () => {
  const why = "这条命令缺少独立配置，请改用查询子命令";
  await withHook(() => ({ reason: "failed", why }));
  expect(await outcome(read, 1, loginText)).toMatchObject({ reason: "failed", notice: why });
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await notes()).toHaveLength(0);
  const borrowed = await credentialOutcome(app, "lender", runId, { command: name, args: read, code: 1, output: loginText });
  expect(borrowed).toEqual({ reason: "failed" });
  for (const reason of ["failed", "ok"] as const) {
    const privateNote = "出借人独立配置的诊断";
    await withHook(call => call.reported ? { reason, why: privateNote } : null);
    await credentialOutcome(app, "lender", runId, { command: name, args: read, code: 1, output: loginText });
    const out = await report(read, { kind: "denied" });
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("插件看了这次输出");
    expect(out.text).not.toContain(privateNote);
    expect(await all(app.db, "select data from run_events where run_id=? and data like ?", runId, "%" + privateNote + "%")).toEqual([]);
  }
});

it("Agent 报告后插件不同意：不按报告处理，把插件的判断告诉 Agent", async () => {
  await withHook((call) => call.reported ? { reason: "failed", why: "参数 --item 写错了" } : null);
  expect((await outcome(read, 1, deniedText)).reason).toBe("failed");
  const out = await report(read, { kind: "denied", apply_url: url });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("判断不是没登录、登录过期或没权限：参数 --item 写错了");
  expect(out.text).toContain("没有按“没有权限”处理");
  expect(await notes()).toHaveLength(0);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect((await report(read, { kind: "denied" })).text).toContain("已经报告过了");
});

it("Agent 报告没权限、插件看了改判登录过期：按插件的判断处理", async () => {
  const hook = vi.fn<NonNullable<CredentialCommand["outcome"]>>((call) => call.reported ? { reason: "expired" } : null);
  await withHook(hook);
  await outcome(read, 1, "✗ token invalid\n");
  const out = await report(read, { kind: "denied", why: "输出写着 token invalid" });
  expect(out.text).toContain("判断是登录过期（你报告的是没有权限）");
  expect((await credentialHold(app, "reader", kind)).state).toBe("expired");
  expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ reported: { kind: "denied", why: "输出写着 token invalid" } }), expect.anything());
});

it("通用拒绝也走已有只读资源的重查流程，写入、缺资源和认证错误都不触发", async () => {
  app.config.credentials.lending = "auto";
  app.config.credentials.ownerFallback = true;
  const denied = JSON.stringify({ isError: true, content: [{ type: "text", text: '{"code":"PERMISSION_DENIED"}' }] });
  for (const args of [write, ["show"]]) {
    const r = await outcome(args, 0, denied);
    expect(r).toMatchObject({ reason: "failed", notice: expect.stringContaining("不满足自动换登录") });
    expect(r.notice).toContain(args === write ? "无法确认这条命令只读" : "无法确定要核验的资源");
    expect(r.retryDenied || r.retryUnknown).toBeFalsy();
  }
  const skipped = await all<{ detail: string }>(app.db, "select detail from incidents where code='access' and run_id=?", runId);
  expect(skipped.map(row => JSON.parse(row.detail).blocked).sort()).toEqual(["notRead", "resource"]);
  const offline = await outcome(read, 1, "Error: connect ETIMEDOUT");
  expect(offline.notice).toContain("网络或服务暂时不可用");
  expect(offline.retryDenied || offline.retryUnknown).toBeFalsy();
  const query = ["show", "--project", "sample"];
  for (const message of ["API error: Unauthorized", "Error: HTTP 429", "EACCES: permission denied, open '/tmp/a'",
    "HTTP 403: token expired", "HTTP 403: Rate limit exceeded", '{"ok":false,"error":{"message":"[Errno 13] Permission denied: file"}}']) {
    const r = await outcome(query, 1, message);
    expect(r.reason).toBe("failed");
    expect(r.retryDenied || r.retryUnknown).toBeFalsy();
  }
  expect(await all(app.db, "select 1 from credential_access")).toEqual([]);
  expect(await outcome(query, 0, '{"status":"error","error":{"message":"Access denied"}}')).toMatchObject({ reason: "denied", retryDenied: true });
  expect(await outcome(query, 0, denied)).toMatchObject({ reason: "denied", retryDenied: true });
  expect(await outcome(query, 1, "✗ Sample API error: Permission Denied")).toMatchObject({ reason: "denied", retryDenied: true });
  expect(await outcome(query, 1, '{"error":{"message":"permission denied"}}\nHTTP 403 Forbidden')).toMatchObject({ reason: "denied", retryDenied: true });
  expect(await all(app.db, "select allowed from credential_access")).toEqual([{ allowed: 0 }]);
  // A successful query may list a failed job. The job's error says nothing about the viewer's login.
  const job = '{"id":"job-1","status":"failed","error":"Access denied"}';
  const jobs = ["show", "--project", "jobs"];
  for (const output of ["Task results:\n  " + job, '{"id":"job-0","status":"success"}\n' + job]) {
    expect.soft(await outcome(jobs, 0, output), output).toEqual({});
    expect.soft(await knownAccess(app, kind, "project:jobs", "reader"), output).toBeUndefined();
  }
  // The OS can deliver either stream first. A conflicting diagnostic must not replace a successful answer.
  const stdout = '{"ok":true,"data":[{"id":1}]}\n', stderr = '{"ok":false,"error":{"code":"PERMISSION_DENIED"}}\n';
  const streams = { stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(stderr).toString("base64") };
  const mixed = ["show", "--project", "mixed"];
  for (const output of [stdout + stderr, stderr + stdout]) {
    const result = await outcome(mixed, 0, output, token, streams);
    expect.soft(result.retryDenied || result.retryUnknown, output).toBeFalsy();
    expect.soft(result.reason, output).not.toBe("denied");
    expect.soft(result.notice ?? "", output).not.toContain("report_command_trouble");
    expect.soft(await knownAccess(app, kind, "project:mixed", "reader"), output).toBeUndefined();
    expect.soft(executedCommands(runId, name, mixed)[0]?.output).toBe(output);
  }
  // The outcome endpoint alone cannot initiate an execution or contact the lender.
  expect(verify).not.toHaveBeenCalled();
  expect(await notes()).toEqual([]);
});

it("执行编号只认本轮同程序最新的一次失败，不能串参数、覆盖成功或重复报告", async () => {
  const ctx = (await toolContextForToken(app, token))!;
  const failed = async (args: string[]) => {
    const { notice } = await outcome(args, 1, deniedText);
    expect(notice).not.toContain(args.at(-1));
    return /execution_id=([\da-f]{16})/.exec(notice)![1]!;
  };
  const args = ["show", "--project", "long-query-" + "x".repeat(400)];
  const id = await failed(args);
  const tell = (execution_id: string, extra = {}) => callTool(ctx, "report_command_trouble",
    { command: name, execution_id, kind: "denied", why: "服务拒绝查询", ...extra });
  expect((await tell(id, { command: "different" })).isError).toBe(true);
  expect((await tell(id, { args: read })).isError).toBe(true);
  const other = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "第二轮", input: {} })).id;
  expect((await callTool({ ...ctx, runId: other }, "report_command_trouble",
    { command: name, execution_id: id, kind: "denied", why: "拒绝" })).isError).toBe(true);
  const newer = await failed(args);
  expect(newer).not.toBe(id);
  expect((await tell(id)).isError).toBe(true);
  await outcome(args, 0, '{"ok":true}');
  expect((await tell(newer)).isError).toBe(true);
  expect(verify).not.toHaveBeenCalled();
  const stale = await failed(args);
  executedCommands(runId, name, args)[0]!.at -= 31 * 60_000;
  expect((await tell(stale)).isError).toBe(true);
  const latest = await failed(args);
  const results = await Promise.all([tell(latest), tell(latest)]);
  expect(results.filter(r => !r.isError)).toHaveLength(1);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(verify).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ command: { name, args } }));

});

it("退出码零但协议明确失败仍能报告，认证、服务端和插件已判定的失败不能改判", async () => {
  const args = ["show", "--project", "sample"];
  const r = await outcome(args, 0, '{"isError":true,"content":[]}');
  const id = /execution_id=([\da-f]{16})/.exec(r.notice)![1];
  const out = await report(args, { kind: "denied", execution_id: id, args: undefined });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("sample-owner");
  const blocked = async (code: number, message: string) => {
    await outcome(read, code, message);
    expect((await report(read, { kind: "denied" })).text).toMatch(/明确诊断|成功/);
  };
  await blocked(1, "HTTP 401");
  await blocked(1, '{"progress":1}\nHTTP 401');
  await blocked(0, '{"ok":false,"error":{"code":503}}');
  await withHook(() => ({ reason: "ok" }));
  await blocked(4, deniedText);
  await withHook(() => ({ reason: "failed", why: "参数有误" }));
  await blocked(4, deniedText);
  expect(verify).toHaveBeenCalledTimes(1);
});

it("申请链接要完整出现并符合域名限制，不把丢弃的链接交给插件或后续流程", async () => {
  drop();
  const hook = vi.fn<NonNullable<CredentialCommand["outcome"]>>(() => null);
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: waitingLogin,
    provides: { commands: [{ name, outcome: hook, outcomes: { applyHosts: ["apply.example.test"] } }] } }, () => ({}), app);
  for (const [output, link] of [[deniedText, url.slice(0,-1)], [deniedText.replace("apply.", "other."), url.replace("apply.", "other.")]] as const) {
    await outcome(read, 1, output);
    const r = await report(read, { kind: "denied", apply_url: link });
    expect(r.text).toContain("没有采用");
    expect(r.text).not.toContain(link);
    expect(hook.mock.calls.at(-1)![0].reported?.applyUrl).toBeUndefined();
  }
  const results = await all(app.db, "select data from run_events where run_id=? and data like '%commandTrouble%'", runId);
  expect(JSON.stringify(results)).not.toContain("https://");
});

it("AI 报告之后也要按发起人当前的规则核对，不借用上一次的审批", async () => {
  app.config.credentials.ownerFallback = true;
  for (const action of ["deny", "approve"] as const) {
    const args = ["show", "--project", action];
    await outcome(args, 1, deniedText);
    app.config.security.operationRules = [{ id: "rule", revision: 1, enabled: true, action, match: { kind: "command", executable: name } }];
    const result = await report(args, { kind: "denied" });
    expect(result.text).toContain("当前命令规则");
    expect(result.text).not.toContain("sample-owner");
  }
  expect(verify).not.toHaveBeenCalled();
  expect(await listAsks(app, { status: "pending" })).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toEqual([]);
});

it.each(["规则收紧", "发起人已查到", "运行令牌撤销"])("AI 报告后等待预检期间%s，旧报告不能启动借用", async change => {
  app.config.credentials.ownerFallback = true;
  const args = ["show", "--project", "sample"];
  const { notice } = await outcome(args, 1, deniedText);
  const execution_id = /execution_id=([\da-f]{16})/.exec(notice)![1];
  verify.mockImplementationOnce(async () => {
    if (change === "规则收紧") {
      app.config.security.operationRules = [{ id: "rule", revision: 1, enabled: true, action: "deny", match: { kind: "command", executable: name } }];
    } else if (change === "运行令牌撤销") await revokeToolToken(token);
    else await outcome(args, 0, '{"ok":true}');
    return { allowed: true, verifiedRead: true };
  });
  const out = await report(args, { kind: "denied", execution_id });
  expect(verify).toHaveBeenCalledOnce();
  expect(out.text).not.toContain("sample-owner");
  if (change !== "运行令牌撤销") expect((await report(args, { kind: "denied", execution_id })).isError).toBe(true);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toEqual([]);
});

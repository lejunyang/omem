import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandLoginNote } from "../../../../src/kernel/agent/credentials/login-note.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { commandGateDir, gatePaths } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { rememberExecuted } from "../../../../src/kernel/agent/commands/command-record.ts";
import { flushTroubles } from "../../../../src/kernel/agent/run/run-trouble.ts";
import { pathAccess, sandboxView } from "../../../../src/kernel/agent/sandbox/sandbox-access.ts";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { loadPlugins, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { toolCapability } from "../../../../src/kernel/identity/tools.ts";
import { configPath } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, updateUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const posixIt = it.runIf(process.platform !== "win32");
// A command no credential plugin owns, kept under a command rule only so that omem's wrapper runs it.
const tool = "sample-tool";
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, home: string;

beforeEach(async () => {
  // Not under /tmp: inside omem's sandbox /tmp is always the run's own private folder.
  home = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/var/tmp", "omem-command-trouble-home-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  app = await testApp();
  runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  token = issueToolToken({ userId: "owner", actor: "agent", commandHomeUser: "owner", runId, spaceId: "personal", spaces: null, tools: new Set(["report_command_trouble"]) });
  app.config.security.operationRules = [{ id: "watch-sample", enabled: true, revision: 1, match: { kind: "command", executable: tool }, action: "log" }];
  commandGateDir(app);
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  writeFileSync(join(bin, tool), `#!/usr/bin/env node
process.stderr.write(process.env.FAIL_TEXT || "");
process.exit(process.env.FAIL_TEXT ? 3 : 0);
`, { mode: 0o755 });
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  await revokeToolToken(token); vi.unstubAllEnvs();
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});

function wrapper(args: string[], failText: string, name = tool) {
  const p = spawn(process.execPath, [gatePaths(app.home).script, name, ...args], { env: { ...process.env, FAIL_TEXT: failText, OMEM_URL: app.baseUrl, OMEM_TOKEN: token } });
  let err = "";
  p.stderr.on("data", (d) => err += d);
  return new Promise<{ code: number | null; err: string }>((resolve) => p.once("close", (code) => resolve({ code, err })));
}
const report = async (a: Record<string, unknown>, ctx?: ToolContext) =>
  callTool(ctx ?? (await toolContextForToken(app, token))!, "report_command_trouble", { command: tool, args: [], why: "输出写着出错了", ...a });
const troubles = () => all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '命令%' or title like '%沙箱%' order by at, rowid");

it("不归凭据插件的命令失败：垫片记下这次执行，提示每轮每个程序只给一次；报告没登录记给本人", async () => {
  const first = await wrapper(["list"], "error: not logged in, run `sample-tool login`\n");
  expect(first.code).toBe(3);
  expect(first.err).toContain("not logged in");
  expect(first.err).toMatch(/\[omem\] 这条命令失败了。.*report_command_trouble.*sample-tool 再失败不再提示/);
  const second = await wrapper(["list", "--all"], "error: something else\n");
  expect(second.code).toBe(3);
  expect(second.err).not.toContain("[omem]");
  // A subsequent success supersedes a failure that the agent has not reported yet.
  expect((await wrapper(["list", "--all"], "")).code).toBe(0);
  expect((await report({ args: ["list", "--all"], kind: "no_login" })).isError).toBe(true);
  expect((await wrapper(["ok"], "")).code).toBe(0);
  const out = await report({ args: ["list"], kind: "no_login", why: "输出写着 not logged in" });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("omem 管不了 sample-tool 的登录");
  expect((await report({ args: ["list"], kind: "no_login" })).text).toContain("已经报告过了");
  await flushTroubles(app);
  expect((await troubles()).map((t) => t.title)).toEqual(["命令的登录失效了"]);
});

it("不归凭据插件的命令：报告没登录后同一条命令过一会儿成功了，记成例子；下次同样的输出不用报告直接认出", async () => {
  const failText = (n: number, code: string) => `error: session for account ${n} is not logged in (code ${code})\n`;
  expect((await wrapper(["list"], failText(12, "7f3e9a2b1c"))).code).toBe(3);
  const out = await report({ args: ["list"], kind: "no_login", why: "输出写着 \"session for account 12 is not logged in\"" });
  expect(out.isError, out.text).toBe(false);
  expect(await all(app.db, "select 1 from command_trouble_reports where plugin = '' and kind = 'unauthenticated'")).toHaveLength(1);
  // Logged in again a few minutes later: the wrapper says so when the same command succeeds (the gate asks it to).
  await run(app.db, "update command_trouble_reports set created_at = ?", new Date(Date.now() - 5 * 60_000).toISOString());
  expect((await wrapper(["list"], "")).code).toBe(0);
  expect(await all<{ pattern: string }>(app.db, "select pattern from learned_command_troubles where plugin = ''")).toEqual([{ pattern: "session for account <n> is not logged in" }]);
  const again = await wrapper(["list", "--all"], failText(99, "aaaa1111bb"));
  expect(again.err).toContain("[omem] omem 按之前确认过的例子认出这是没登录");
  expect(again.err).toContain("omem 管不了 sample-tool 的登录");
  expect(again.err).not.toContain("report_command_trouble");
  const shown = await server.inject({ method: "GET", url: "/api/command-troubles/learned?host=1" });
  expect(shown.json().examples).toMatchObject([{ program: tool, kind: "unauthenticated", hits: 1 }]);
});

it("omem 没看到的命令不按报告处理；没登录、没权限要先有失败的执行", async () => {
  const none = await report({ command: "other-tool", args: ["x"], kind: "denied" });
  expect(none.isError).toBe(true);
  expect(none.text).toContain("omem 没看到这条命令的执行");
  // A command that worked is not kept as a failure to report either.
  await wrapper(["ok"], "");
  expect((await report({ args: ["ok"], kind: "denied" })).text).toContain("omem 没看到这条命令的执行");
});

it("没权限：链接要在输出里，不归插件的命令只记给本人", async () => {
  const url = "https://apply.example.test/x";
  await wrapper(["get", "a"], `permission denied, apply at ${url}\n`);
  const out = await report({ args: ["get", "a"], kind: "denied", apply_url: url });
  expect(out.text).toContain("申请链接：" + url);
  expect(out.text).toContain("不归凭据插件管");
  await flushTroubles(app);
  expect((await troubles())[0]).toMatchObject({ title: "命令没有权限" });
  expect((await troubles())[0].body).toContain(url);
});

it("找不到程序：omem 自己查这一轮的 PATH，有就说有，没有就记给本人", async () => {
  const there = await report({ kind: "missing_tool", target: tool, why: "command not found" });
  expect(there.text).toContain("omem 没看到这条命令的执行");
  expect(there.text).toContain(`PATH 上有 ${tool}`);
  expect(there.text).toContain("保留原来的启动目录");
  const gone = await report({ command: "make", kind: "missing_tool", target: "no-such-program-xyz", why: "no-such-program-xyz: not found" });
  expect(gone.isError, gone.text).toBe(false);
  expect(gone.text).toContain("PATH 里没有 no-such-program-xyz");
  expect(gone.text).toContain("已记给本人");
  const known = await report({ command: "aad", kind: "missing_tool", why: "aad: command not found" });
  if (known.text.includes("PATH 里没有")) expect(known.text).toContain("omem setup desktop");
  await flushTroubles(app);
  expect((await troubles()).map((t) => t.title)).toContain("命令要的程序没装");
});

posixIt("垫片不算已安装，提示同一凭据唯一可用的子命令，不执行替代命令", async () => {
  const absent = "standalone-fixture";
  const register = async (subs: string[][]) => registerCredential("fixture", {
    id: "account", name: "示例账号", async login() { return { user: "sample" }; },
    provides: { commands: [{ name: absent }, ...subs.map(subcommand => ({ name: tool, subcommand }))] },
  }, () => ({}), app);
  let drop = await register([["project"]]);
  try {
    const guarded = commandGateDir(app)!;
    vi.stubEnv("PATH", guarded + "/" + delimiter + process.env.PATH);
    const help = tool + " project --help";
    expect(await commandLoginNote(app, "owner")).toContain(help);
    const miss = await wrapper(["list"], "", absent);
    expect(miss.code).not.toBe(0);
    expect(miss.err).toContain(help);
    expect((await report({ command: absent, kind: "missing_tool" })).text).toContain(help);
    await flushTroubles(app);
    expect(await troubles()).toEqual([]);
    // An actual missing dependency, an ambiguous match and a separate installation are different.
    expect((await report({ command: "other", target: absent, kind: "missing_tool" })).text).not.toContain(help);
    drop();
    const supply = vi.fn(async () => ({ SAMPLE_TOKEN: "private-token" }));
    drop = await registerCredential("fixture", {
      id: "account", name: "示例账号", async login() { return { user: "sample" }; },
      provides: { commands: [{ name: absent, readOnly: [{ subcommand: ["list"] }], loginEnv: ["SAMPLE_TOKEN"], ownerCommandEnv: supply },
        { name: tool, subcommand: ["project"] }] },
    }, () => ({}), app);
    const collected = await wrapper(["list", "private-arg"], "", absent);
    expect(supply).toHaveBeenCalledOnce();
    expect(collected.err).toContain(help);
    expect(collected.err).not.toMatch(/private-token|private-arg/);
    drop();
    drop = await register([["project"], ["other"]]);
    expect(await commandLoginNote(app, "owner")).toBe("");
    drop();
    drop = await register([["project;exit"]]);
    expect(await commandLoginNote(app, "owner")).toBe("");
    drop();
    drop = await register([["project"]]);
    writeFileSync(join(app.home, "bin-fixtures", absent), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(await commandLoginNote(app, "owner")).toBe("");
    expect((await wrapper([], "", absent)).code).toBe(0);
  } finally { drop(); }
});

it("缺的是命令要用的包：照命令自己给的装法说，不说 PATH", async () => {
  rememberExecuted(runId, { holder: "owner", command: tool, args: ["shot"], cwd: home, code: 3, plugin: null, sandbox: false, remind: true, onBehalf: false,
    output: '{"hint":"Run: npm install -g @sample/shot-lib@24 (uses your browser)","code":"LIB_NOT_FOUND"}\n' });
  const out = await report({ args: ["shot"], kind: "missing_tool", target: "@sample/shot-lib", why: "shot-lib is required" });
  expect(out.text).toContain("`npm install -g @sample/shot-lib@24`");
  expect(out.text).not.toContain("PATH 里没有");
  await flushTroubles(app);
  expect((await troubles())[0]).toMatchObject({ title: "命令要的程序没装" });
  expect((await troubles())[0].body).toContain("npm install -g @sample/shot-lib@24");
  expect((await troubles())[0].body).not.toContain("加进 omem 服务的 PATH");
});

/** A run in the owner's own sandbox, as own-run.ts plans it: the work folder writable, HOME read-only, a login folder masked. */
async function ownSandboxCtx(work: string, extra: Partial<{ network: boolean; hidden: string[] }> = {}): Promise<ToolContext> {
  const data = realpathSync(app.home);
  const login = join(home, ".ssh");
  const plan = { ro: [], rw: [work], hide: [data, ...(extra.hidden ?? []), "/tmp"], masked: [login], work: { ro: [], rw: [work] }, links: [] };
  const own = { home, data, hidden: extra.hidden ?? [], masked: [login], state: [], writable: [], runtime: [], secretEnv: [], readOnly: false,
    network: extra.network ? { socket: "/nonexistent" } : undefined, plan };
  return { ...(await toolContextForToken(app, token))!, commandSandbox: { profile: { env: {} }, workspace: { ro: [], rw: [work] }, own } as never };
}

posixIt("沙箱：按这一轮的挂载回答；挂着的路径说沙箱允许，不当成沙箱问题", async () => {
  const work = join(home, "work");
  mkdirSync(work);
  const ctx = await ownSandboxCtx(work);
  const view = sandboxView(ctx.commandSandbox)!;
  expect(pathAccess(view, join(work, "out.txt")).access).toBe("rw");
  expect(pathAccess(view, "~/notes/a.txt").access).toBe("ro");
  expect(pathAccess(view, "~/.ssh/id_rsa")).toMatchObject({ access: "hidden", by: "login" });
  expect(pathAccess(view, join(realpathSync(app.home), "omem.db")).access).toBe("hidden");
  const allowed = await report({ kind: "sandbox", target: join(work, "out.txt"), access: "write" }, ctx);
  expect(allowed.text).toContain("omem 的沙箱允许写");
  expect(allowed.text).toContain("不是 omem 的沙箱");
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  const login = await report({ kind: "sandbox", target: "~/.ssh/id_rsa", why: "Permission denied" }, ctx);
  expect(login.text).toContain("登录信息");
});

posixIt("临时文件和凭据刷新不会变成开放上级目录的申请", async () => {
  const work = join(home, "work"), out = join(home, "reports");
  mkdirSync(work); mkdirSync(out);
  const ctx = await ownSandboxCtx(work);
  for (const [file, why, advice] of [["draft.ab123.tmp", "read only", "临时文件"], ["session", "刷新凭据失败", "凭据插件"], [".credentials.123.tmp", "只读", "凭据插件"]]) {
    const blocked = await report({ kind: "sandbox", target: join(out, file), access: "write", why }, ctx);
    expect(blocked.text).toContain(advice);
    expect(blocked.text).toContain("上级目录");
  }
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  expect(app.config.agents.ownSandbox.writable).toEqual([]);
});

posixIt("沙箱：本人沙箱里只读的位置，问本人要不要加进可写目录，同意后写进设置", async () => {
  const work = join(home, "work"), out = join(home, "reports");
  mkdirSync(work); mkdirSync(out);
  const ctx = await ownSandboxCtx(work);
  const blocked = await report({ kind: "sandbox", target: join(out, "today.md"), access: "write", why: "Read-only file system" }, ctx);
  expect(blocked.isError, blocked.text).toBe(false);
  expect(blocked.text).toContain("确实不让写");
  expect(blocked.text).toContain("~/work");
  expect(blocked.text).toContain("已问本人");
  const [ask] = await listAsks(app, { status: "pending" });
  expect(ask.question).toContain("~/reports");
  // The same question is not asked twice while it waits.
  expect((await report({ kind: "sandbox", target: join(out, "other.md"), access: "write" }, ctx)).text).toContain("之前问过");
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect(app.config.agents.ownSandbox.writable).toEqual([out]);

  // Approving another directory must not make it writable if the settings cannot be saved.
  const more = join(home, "drafts");
  mkdirSync(more);
  await report({ kind: "sandbox", target: join(more, "notes.md"), access: "write" }, ctx);
  const [next] = await listAsks(app, { status: "pending" });
  expect(next.question).toContain("~/drafts");
  const file = configPath(app.home);
  renameSync(file, file + ".saved");
  mkdirSync(file);
  await expect(answerAsk(app, next.id, { by: "owner", choice: 0 })).rejects.toThrow();
  expect(app.config.agents.ownSandbox.writable).toEqual([out]);
});

posixIt("沙箱：没开出网隔离时网络不归 omem 管；开了时按出网规则回答，默认不允许的问本人加规则", async () => {
  const work = join(home, "work");
  mkdirSync(work);
  expect((await report({ kind: "sandbox", target: "https://api.example.test/v1", why: "connection refused" }, await ownSandboxCtx(work))).text).toContain("不经过 omem 的出网控制");
  const isolated = await ownSandboxCtx(work, { network: true });
  app.config.security.egress.default = "deny";
  const denied = await report({ kind: "sandbox", target: "api.example.test:443", why: "被拒绝" }, isolated);
  expect(denied.text).toContain("默认的出网策略不允许访问 api.example.test");
  const [ask] = await listAsks(app, { status: "pending" });
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect(app.config.security.operationRules.find((r) => r.id === "egress-allow/api.example.test")).toMatchObject({ action: "allow", match: { kind: "http", host: "api.example.test" } });
  expect((await report({ kind: "sandbox", target: "api.example.test", why: "被拒绝" }, isolated)).text).toContain("允许访问 api.example.test");
});

it("连不上本机的 omem 且报 EPERM：答成后端自己的命令沙箱，申请提权后原样重试", async () => {
  await createUser(app, { id: "ann", name: "成员 A" });
  const why = "[omem] 连不上 omem：connect EPERM 127.0.0.1:4317";
  // A member's account sandbox without omem's egress control used to be told "omem 的沙箱不挡任何地址".
  const profile = { env: {}, ownAccount: { userId: "ann", backend: "codex", home: join(home, "accounts", "ann"), env: {}, hide: [], ro: [] } };
  const member = { ...(await toolContextForToken(app, token))!, userId: "ann", commandHomeUser: "ann", commandSandbox: { profile, workspace: { ro: [], rw: [] } } as never };
  for (const [target, ctx] of [["127.0.0.1:4317", member], ["http://localhost:4317/mcp", undefined], ["lark-cli", member]] as const) {
    const out = await report({ command: "lark-cli", args: ["im", "+chat-messages-list"], kind: "sandbox", target, why }, ctx);
    expect(out.isError, out.text).toBe(false);
    expect(out.text).toContain("Agent 后端自己的命令沙箱");
    expect(out.text).toContain("申请提权");
    expect(out.text).toContain("原样重试同一条命令");
    expect(out.text).not.toMatch(/不挡任何地址|不在 omem 的沙箱里/);
  }
  // Refused some other way: not this answer.
  expect((await report({ command: "lark-cli", kind: "sandbox", target: "127.0.0.1:4317", why: "connect ECONNREFUSED 127.0.0.1:4317" }, member)).text).not.toContain("申请提权");
});

it("浏览器打不开：按执行器的出网代理这一轮实际拒绝的主机回答，chrome-error:// 对到最近被拒绝的那个", async () => {
  await createUser(app, { id: "ann", name: "小林" });
  await updateUser(app, "owner", { name: "小王" });
  const ctx = { ...(await toolContextForToken(app, token))!, userId: "ann", commandHomeUser: "ann", commandSandbox: { profile: { env: {} }, workspace: { ro: [], rw: [] } } as never };
  await addRunEvent(app, runId, "status", { text: "出网代理拒绝了 admin.example.test:443", egressDenied: { reason: "omem 的操作规则「不访问后台」不允许 Agent 执行这项操作。",
    rule: "不访问后台", private: true, local: false, host: "admin.example.test:443", name: "admin.example.test", at: Date.now(), member: "ann", source: "executor" } });
  const aad = (target: string) => report({ command: "aad", args: ["omem-browser", "open", "admin", "--url", "https://admin.example.test/"], kind: "sandbox", target, why: "页面是 ERR_TUNNEL_CONNECTION_FAILED" }, ctx);
  const page = await aad("chrome-error://chromewebdata/");
  expect(page.isError, page.text).toBe(false);
  expect(page.text).toContain("代理最近拒绝的是 admin.example.test");
  expect(page.text).toContain("这一轮是替小林运行的：omem 的出网规则「不访问后台」不允许这一轮的浏览器访问 admin.example.test");
  expect(page.text).toContain("请小王在 设置 → 安全 → 操作规则 放行 admin.example.test");
  expect(page.text).not.toContain("不挡任何地址");
  expect((await aad("https://admin.example.test/console")).text).toContain("代理确实拒绝了 admin.example.test");
  // Never refused in this run: a public or a company's private address is not omem's doing (the member's own
  // profile may reach both); this machine's own address would be refused as it stands.
  expect((await aad("93.184.215.14")).text).toContain("这一轮的代理没有拒绝过 93.184.215.14");
  expect((await aad("10.1.2.3")).text).toContain("这一轮的代理没有拒绝过 10.1.2.3");
  expect((await aad("127.0.0.1")).text).toContain("按现在的规则会拒绝");
});

it("不在 omem 沙箱里的运行：沙箱报告记成后端自己的沙箱", async () => {
  const out = await report({ kind: "sandbox", target: "/etc/x", access: "write", why: "Operation not permitted" });
  expect(out.text).toContain("不在 omem 的沙箱里");
  await flushTroubles(app);
  expect((await all<{ title: string }>(app.db, "select title from notifications")).map((n) => n.title)).toContain("后端自己的沙箱挡住了命令");
});

it("凭据插件也能登记自己的工具：成员可用的照常给成员，工具里拿得到调用者自己的登录", async () => {
  await createUser(app, { id: "ann", name: "成员 A" });
  const dir = join(app.home, "plugins", "credtool");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: credtool\nname: 示例插件\npermissions:\n  credential: true\n");
  writeFileSync(join(dir, "server.mjs"), `export default api => {
    api.credential({ id: "demo", name: "示例账号", provides: { commands: [{ name: "demo-cli" }] }, async login() { return { user: "demo" }; } });
    api.tool({ name: "credtool_request_access", description: "申请示例资源的权限", members: true, schema: api.z.object({ resource: api.z.string() }),
      handler: (ctx, a) => { const login = ctx.credential("demo"); return login ? "以 " + ctx.userId + " 的登录申请 " + a.resource : ctx.userId + " 还没登录示例账号"; } });
  };`);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await trustPlugin(app, "credtool", "inprocess");
  expect(toolCapability("credtool_request_access")).toBe("ask.send");
  const member = issueToolToken({ actor: "agent", userId: "ann", commandHomeUser: "ann", runId, spaceId: "personal-ann", spaces: ["personal-ann"], tools: new Set(["credtool_request_access"]) });
  try {
    const call = async () => callTool((await toolContextForToken(app, member))!, "credtool_request_access", { resource: "project:a" });
    expect((await call()).text).toBe("ann 还没登录示例账号");
    mkdirSync(accountHome(app, "ann"), { recursive: true });
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('ann','credtool:demo','logged-in',?)", JSON.stringify({ scope: "self" }));
    expect((await call()).text).toBe("以 ann 的登录申请 project:a");
  } finally { await revokeToolToken(member); }
});

posixIt("沙箱：成员账号沙箱挡住的可授权路径，给本人发挂载授权卡；登录路径不发", async () => {
  await createUser(app, { id: "ann", name: "成员 A" });
  const work = join(home, "work"), acct = join(home, "accounts", "ann");
  mkdirSync(work); mkdirSync(acct, { recursive: true });
  const shared = mkdtempSync(join(dirname(home), "omem-command-trouble-shared-"));
  try {
    const blocked = join(shared, "out.txt");
    const profile = { env: {}, ownAccount: { userId: "ann", backend: "codex", home: acct, env: {}, hide: [realpathSync(app.home)], ro: [], masked: [join(acct, ".ssh")] } };
    const ctx = { ...(await toolContextForToken(app, token))!, userId: "ann", commandHomeUser: "ann", commandSandbox: { profile, workspace: { ro: [], rw: [work] } } as never };
    expect(pathAccess(sandboxView(ctx.commandSandbox)!, join(acct, "x")).access).toBe("rw");
    const out = await report({ kind: "sandbox", target: blocked, access: "write", why: "Read-only file system" }, ctx);
    expect(out.text).toContain("确实不让写");
    expect(out.text).toContain("已请本人决定");
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.question).toContain(shared);
    expect(ask.options.map(o => o.label)).toEqual(["让他的运行可以读", "让他的运行可以读写", "这个空间的运行都可以读", "不行"]);
    // A login path stays a plain explanation: no card.
    const login = await report({ kind: "sandbox", target: "~/.ssh/id_rsa", why: "denied" }, ctx);
    expect(login.text).toContain("登录信息");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(1);
  } finally { rmSync(shared, { recursive: true, force: true }); }
});

posixIt("沙箱：访客轮次不发挂载授权卡，报告直接被拒", async () => {
  const guest = issueToolToken({ userId: "owner", actor: "agent", role: "guest", commandHomeUser: null, runId, spaceId: "personal", spaces: null, tools: new Set(["report_command_trouble"]) });
  try {
    const out = await callTool((await toolContextForToken(app, guest))!, "report_command_trouble",
      { command: tool, args: [], kind: "sandbox", target: "/srv/secret", access: "write", why: "denied" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("只有 omem 自己的运行");
    expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
  } finally { await revokeToolToken(guest); }
});

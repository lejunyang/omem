import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialDef } from "../packages/plugin-sdk/credential.ts";
import { answerAsk, listAsks } from "../src/agents/asks.ts";
import { accountHome } from "../src/agents/accounts.ts";
import { commandGate, commandGateDir, gatePaths } from "../src/agents/command-gate.ts";
import { ownerLendLine } from "../src/agents/credential-execution.ts";
import { noteOwnerLent, takeOwnerLent } from "../src/agents/credential-outcome.ts";
import { digest } from "../src/agents/operation-policy.ts";
import { knownAccess, recordAccess } from "../src/agents/credential-access.ts";
import { checkCredential, credentialHold, registerCredential, setCredentialSharing } from "../src/agents/credentials.ts";
import { credentialWaits } from "../src/agents/credential-wait.ts";
import { createRun } from "../src/agents/runs.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../src/agents/sandbox.ts";
import { issueToolToken, revokeToolToken } from "../src/agents/tools.ts";
import { all, run } from "../src/core/db.ts";
import { createUser } from "../src/core/users.ts";
import { startServer } from "../src/server/http.ts";
import { testApp } from "./helpers.ts";

const name = "sample-read", kind = "fixture:account", args = ["show", "--project", "sample"];
const resource = "project:sample", url = "https://example.test/request";
let app: ReturnType<typeof testApp>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, ownerHome: string, drop: () => void;
const linuxSandbox = process.platform === "linux" && sandboxSupport().ok;
const check = vi.fn<NonNullable<CredentialDef["check"]>>();
const judge = vi.fn<NonNullable<import("../packages/plugin-sdk/credential.ts").CredentialCommand["judge"]>>();
const verify = vi.fn<NonNullable<CredentialDef["precheck"]>>();
const readOnlyCall = vi.fn<NonNullable<import("../packages/plugin-sdk/credential.ts").CredentialCommand["readOnlyCall"]>>();
/** The fixture's login; a test about a member who has not logged in yet keeps it waiting on the link. */
let login: CredentialDef["login"] = async () => ({ user: "demo" });
const waitingLogin: CredentialDef["login"] = (ctx, show) => {
  show({ url: "https://example.test/login" });
  return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
};
function hold(user: string, scope: "all" | "self") {
  if (user !== "owner") mkdirSync(accountHome(app, user), { recursive: true });
  run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", user, kind, JSON.stringify({ scope }));
}
function registerFixture(ownerLogin?: CredentialDef["ownerLogin"]) {
  drop = registerCredential("fixture", { id: "account", name: "示例账号", login: (ctx, show) => login(ctx, show), ownerLogin,
    check, precheck: verify, provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], readOnlyCall: (call, ctx) => readOnlyCall(call, ctx), state: [".sample"],
      resource: [{ key: "project:{option.project}", match: {} }], outcomes: { denied: [{ json: "$.code", equals: "DENIED" }], applyUrl: "$.url" } }] },
  }, () => ({}), app);
}
beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "credential-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = testApp();
  createUser(app, { id: "reader", name: "用户" });
  runId = createRun(app, { kind: "ask", spaceId: "personal-reader", title: "示例", input: {} }).id;
  token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  check.mockReset().mockResolvedValue({ state: "ok" });
  verify.mockReset().mockImplementation(async (_ctx, req) => {
    // The fixture's resource service grants the reader one project and one complete command form.
    const allowed = req.user === "reader" && req.resource === resource;
    const exact = req.command?.name === name && JSON.stringify(req.command.args) === JSON.stringify(args);
    return { allowed, verifiedRead: allowed && exact ? true : undefined };
  });
  judge.mockReset().mockReturnValue(null);
  readOnlyCall.mockReset().mockReturnValue(false);
  login = waitingLogin;
  registerFixture();
  commandGateDir(app);
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  const win = process.platform === "win32";
  const program = win ? name + ".cjs" : name;
  writeFileSync(join(bin, program), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.env.REQUESTER_ONLY) {
  if (process.env.REQUESTER_ONLY === "stdout") console.log(JSON.stringify({code:"DENIED",url:"https://example.test/request"}));
  else console.error(JSON.stringify({code:"DENIED",url:"https://example.test/request"}));
  process.exitCode = 7;
} else {
  const path = require("node:path");
  const login = path.join(process.env.HOME, ".sample", "fixture-account");
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied"))) {
    console.error(JSON.stringify({code:"DENIED"})); process.exit(7);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-text"))) {
    // A refusal the plugin did not declare, in the shape many tools print.
    console.log(JSON.stringify({status:"error",data:null,error:{message:"Sample API error: Permission Denied",code:-1}})); process.exit(1);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-plain"))) {
    // Plain text no JSON pattern can read: only the plugin's own code (outcome) recognizes it.
    console.error("你没有项目 sample 的访问权限，申请：https://example.test/apply-plain"); process.exit(1);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-url"))) {
    console.error(JSON.stringify({code:"DENIED",url:"https://example.test/request"})); process.exit(7);
  }
  const argv = process.argv.slice(2);
  if (argv.includes("--big")) { process.stdout.write("a".repeat(Number(argv[argv.indexOf("--big") + 1])) + "end"); return; }
  if (argv.includes("--write")) fs.writeFileSync(argv[argv.indexOf("--write") + 1], "written");
  console.log(JSON.stringify({ args:process.argv.slice(2), cwd:process.cwd(), files:fs.readdirSync("."), token:!!process.env.OMEM_TOKEN,
    ownCommandLogin:process.env.FIXTURE_TOKEN === "fixture-reader-access", otherEnv:!!process.env.FIXTURE_OTHER_TOKEN,
    login:fs.existsSync(login) ? fs.readFileSync(login,"utf8") : null, privateVisible:fs.existsSync(path.join(process.env.HOME, "unshared-fixture", "private")) }));
  process.stderr.write(Buffer.from([0xff,0x0a]));
}
`, { mode: 0o755 });
  if (win) writeFileSync(join(bin, name + ".cmd"), `@node "%~dp0\\${program}" %*\r\n`);
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  revokeToolToken(token); drop(); vi.unstubAllEnvs(); setSandboxSupportForTests(undefined);
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});
async function gate(argv = args, extra = {}, auth = token) {
  const r = await server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + auth },
    payload: { command: name, args: argv, cwd: app.home, credentialExecution: true, ...extra } });
  return { status: r.statusCode, ...r.json() };
}
function wrapper(auth = token, deniedOutput = "1") {
  const p = spawn(process.execPath, [gatePaths(app.home).script, name, ...args], { env: { ...process.env, REQUESTER_ONLY: deniedOutput, OMEM_URL: app.baseUrl, OMEM_TOKEN: auth } });
  const out: Buffer[] = [], err: Buffer[] = [];
  p.stdout.on("data", d => out.push(d)); p.stderr.on("data", d => err.push(d));
  return new Promise<{ stdout: string; stderr: Buffer; code: number | null }>((resolve, reject) => {
    p.once("error", reject);
    p.once("close", code => resolve({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err), code }));
  });
}

it("缺登录且服务确认发起人有权时由出借人执行，垫片保留两个输出流，空工作目录用后删除", async () => {
  const result = await wrapper();
  expect(result.code).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out).toMatchObject({ args, files: [], token: false });
  expect(existsSync(out.cwd)).toBe(false);
  expect(result.stderr.includes(Buffer.from([0xff, 0x0a]))).toBe(true);
  // Someone else's login runs in a throwaway directory, and the agent is told how to keep what it prints.
  expect(result.stderr.toString()).toContain("一次性的隔离目录");
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { resource, user: "reader", command: { name, args } });
  expect(knownAccess(app, kind, resource, "owner")?.allowed).toBe(1);
  expect(all(app.db, "select action from audit_events where action in ('credentials.command','credentials.precheck')")).toHaveLength(2);
  expect(all(app.db, "select seq from run_events where run_id=? and data like '%发起人缺少有效登录%'", runId)).toHaveLength(1);
});

it("本人登录检查超时后仍按发起人的实时读取权选人，明确缺失后停止出借", async () => {
  check.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const pending = checkCredential(app, "owner", kind);
    await vi.advanceTimersByTimeAsync(120_001);
    await pending;
  } finally { vi.useRealTimers(); }
  expect(credentialHold(app, "owner", kind)).toMatchObject({ state: "none", error: "检查失败，请稍后重试" });
  verify.mockResolvedValueOnce({ allowed: null });
  expect((await gate()).execution).toBeUndefined();
  expect((await gate()).execution?.code).toBe(0);
  check.mockResolvedValueOnce({ state: "missing" });
  await checkCredential(app, "owner", kind);
  expect((await gate()).execution).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(2);
});

it("没权限时没有可用出借：保留本地拒绝结果，再次调用直接给申请链接", async () => {
  hold("reader", "self");
  verify.mockResolvedValue({ allowed: true }); // An advisory result is not enough to lend.
  const first = await wrapper();
  expect(first.code).toBe(7);
  expect(first.stdout).toBe("");
  expect(first.stderr.toString()).toContain(JSON.stringify({ code: "DENIED", url }));
  expect(first.stderr.toString()).toContain("可前往 " + url);
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
  const next = await wrapper();
  expect(next.code).toBe(126);
  expect(next.stderr.toString()).toContain("可前往 " + url);
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["owner", "owner"], ["owner", "owner"]]);
});

it("成员有登录被拒后同一次调用借开放的持有，原 stdout 由借来的结果替换", async () => {
  hold("reader", "self");
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = await wrapper(token, "stdout");
  expect(result.code, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ args });
  expect(result.stderr.toString()).toContain("发起人没有这个资源的权限");
  expect(listAsks(app, { status: "pending" })).toHaveLength(0);
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { command: { name, args }, resource, user: "owner" });
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
  expect(all(app.db, "select 1 from audit_events where action='credentials.command' and detail like '%发起人没有这个资源的权限%'")).toHaveLength(1);
});

it.skipIf(!linuxSandbox)("本人自己的命令首次被拒保留说明，原样再跑借成员的登录", async () => {
  hold("reader", "all");
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const denied = await wrapper(owner);
    expect(denied.code).toBe(7);
    expect(denied.stderr.toString()).toContain("原样再运行一次");
    expect(verify).not.toHaveBeenCalled();
    const lent = await wrapper(owner);
    expect(lent.code, lent.stderr.toString()).toBe(0);
    expect(JSON.parse(lent.stdout)).toMatchObject({ args });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "reader" }), { command: { name, args }, resource, user: "reader" });
    expect(knownAccess(app, kind, resource, "owner")?.allowed).toBe(0);
  } finally { revokeToolToken(owner); }
});

it("未授权令牌、操作规则拒绝、缺资源、非只读、私有出借和 off 都不使用其他登录", async () => {
  expect((await gate(args, {}, "invalid")).status).toBe(401);
  app.config.security.operationRules = [{ id: "deny", revision: 1, enabled: true, action: "deny", match: { kind: "command", executable: name } }];
  expect((await gate()).decision).toBe("deny");
  app.config.security.operationRules = [];
  for (const argv of [["edit", "--project", "sample"], ["show"]]) expect((await gate(argv)).execution).toBeUndefined();
  app.config.credentials.lending = "off";
  expect((await gate()).execution).toBeUndefined();
  app.config.credentials.lending = "auto";
  run(app.db, "update credential_holds set sharing=?", JSON.stringify({ scope: "self" }));
  expect((await gate()).execution).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});

it("缓存、持有人权限及提示性预检不授予执行权；异常、未知、拒绝和多余参数均留在本地", async () => {
  for (const user of ["owner", "reader"]) recordAccess(app, kind, resource, user, true, runId);
  for (const answer of [{ allowed: true }, { allowed: null }, { allowed: false, applyUrl: url }]) {
    verify.mockResolvedValueOnce(answer);
    expect((await gate(args, { user: "owner" })).execution).toBeUndefined();
    expect(verify.mock.lastCall?.[1].user).toBe("reader");
  }
  run(app.db, "delete from credential_access where user_id='reader'");
  verify.mockRejectedValueOnce(new Error("fixture"));
  expect((await gate()).execution).toBeUndefined();
  expect((await gate([...args, "--project", "another"])).execution).toBeUndefined();
  expect(all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
});

it("资源服务回复期间撤回出借时不启动命令", async () => {
  verify.mockImplementationOnce(async () => {
    run(app.db, "update credential_holds set sharing=?", JSON.stringify({ scope: "self" }));
    return { allowed: true, verifiedRead: true };
  });
  expect((await gate()).execution).toBeUndefined();
  expect(all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
});

// /bin/echo substitutes for bubblewrap to inspect the POSIX mount arguments.
it.skipIf(process.platform === "win32")("成员出借只挂载该命令的登录目录，沙箱不可用时不代跑", async () => {
  createUser(app, { id: "lender", name: "出借人" }); hold("lender", "all");
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  const state = join(accountHome(app, "lender"), ".sample"); mkdirSync(state);
  setSandboxSupportForTests({ ok: false });
  expect((await gate()).execution).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const response = await gate();
  const plan = Buffer.from(response.execution.stdout, "base64").toString();
  expect(plan).toContain("--bind " + state + " " + state);
  expect(plan).not.toContain(accountHome(app, "reader"));
  expect(verify.mock.lastCall?.[0].home).toBe(accountHome(app, "lender"));
});


// Real namespaces require Linux with working bubblewrap.
it.skipIf(!linuxSandbox)("在成员沙箱中用出借人的登录运行假命令，只读结果返回发起人", async () => {
  createUser(app, { id: "lender", name: "出借人" }); hold("lender", "all");
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  const home = accountHome(app, "lender");
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-lender");
  mkdirSync(join(home, "unshared-fixture"));
  writeFileSync(join(home, "unshared-fixture", "private"), "fixture");
  const result = await wrapper();
  expect(result.code, result.stderr.toString()).toBe(0);
  const out = JSON.parse(result.stdout);
  expect(out).toMatchObject({ args, files: [], token: false, login: "sample-lender", privateVisible: false });
  expect(existsSync(out.cwd)).toBe(false);
});


it.skipIf(!linuxSandbox)("本人启用沙箱时从本人 HOME 读取，隐藏目录仍不可见", async () => {
  const home = ownerHome;
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-owner");
  const hidden = join(home, "unshared-fixture");
  mkdirSync(hidden);
  app.config.agents.ownSandbox = { mode: "require", hidden: [hidden], writable: [] };
  // Hidden directories are replaced by empty mounts. Probe a file inside the hidden directory.
  writeFileSync(join(hidden, "private"), "fixture");
  const result = await wrapper();
  expect(result.code, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ login: "sample-owner", privateVisible: false, token: false });
});

it.skipIf(!linuxSandbox)("先用已知有权的持有人，随后用本人；两位都被拒绝时保留退出码并结束", async () => {
  for (const id of ["first", "third"]) {
    createUser(app, { id, name: id }); hold(id, "all");
  }
  recordAccess(app, kind, resource, "first", true, runId);
  for (const home of [accountHome(app, "first"), ownerHome]) {
    mkdirSync(join(home, ".sample"));
    writeFileSync(join(home, ".sample", "fixture-denied"), "");
  }
  const result = await wrapper();
  expect(result.code).toBe(7);
  expect(result.stderr.toString()).toContain("DENIED");
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["first", "reader"], ["owner", "reader"]]);
  for (const id of ["first", "owner"]) expect(knownAccess(app, kind, resource, id)?.allowed).toBe(0);
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(1);
});

async function pendingConfirmation() {
  const pending = () => listAsks(app, { userId: "owner", status: "pending" })[0];
  await vi.waitFor(() => expect(pending()?.handler).toBe("credential-confirm"));
  return pending();
}

it.each([1, 2])("没权限时可问未开放且没有权限记录的持有人，任务里不重复发卡（选择 %s）", async choice => {
  hold("reader", "self");
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = wrapper();
  const ask = await pendingConfirmation();
  expect(ask.question).toContain(resource);
  expect(ask.question).toContain([name, ...args].join(" "));
  expect(verify).not.toHaveBeenCalled();
  await answerAsk(app, ask.id, { by: "owner", choice });
  if (choice === 1) {
    expect((await result).code).toBe(0);
    expect((await gate()).execution?.code).toBe(0);
    expect(verify).toHaveBeenCalledTimes(2);
  } else {
    const denied = await result;
    expect(denied.code).toBe(7);
    expect(denied.stderr.toString()).toContain("持有人没同意");
    expect(denied.stderr.toString()).toContain(url);
    expect(await gate()).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
    expect(verify).not.toHaveBeenCalled();
  }
  expect(listAsks(app, { userId: "owner" })).toHaveLength(1);
  expect(all(app.db, "select 1 from audit_events where action='credentials.confirm'")).toHaveLength(1);
});

it.skipIf(!linuxSandbox)("成员和兜底的本人都被拒后，继续用第二位有权限的持有人", async () => {
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"));
  writeFileSync(join(home, ".sample", "fixture-denied-url"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-denied"), "");
  createUser(app, { id: "lender", name: "小林" }); hold("lender", "all");
  recordAccess(app, kind, resource, "lender", true, runId);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code).toBe(0);
  expect(result.notice).toContain("小林");
  expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user])).toEqual([["owner", "owner"], ["lender", "lender"]]);
  expect(knownAccess(app, kind, resource, "owner")?.allowed).toBe(0);
});

it.skipIf(!linuxSandbox)("发起人缺登录，借用等待同意时登录链接已单独发出，登录后下一条用自己的", async () => {
  let finish!: () => void;
  login = async (_ctx, show) => {
    show({ url: "https://example.test/login" });
    await new Promise<void>(resolve => { finish = resolve; });
    return { user: "demo" };
  };
  app.config.credentials.lending = "confirm";
  const result = gate();
  const ask = await pendingConfirmation();
  await vi.waitFor(() => expect(all(app.db, "select link from notifications where user_id='reader' and link=?", "https://example.test/login")).toHaveLength(1));
  expect(verify).not.toHaveBeenCalled();
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  expect((await result).execution?.code).toBe(0);
  finish();
  await vi.waitFor(() => expect(credentialHold(app, "reader", kind).state).toBe("logged-in"));
  expect((await gate()).execution).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(1);
});

it.each(["同意后登录", "登录后同意", "只登录就拒绝", "同意后未登录到期"])("持有人登录过期，卡片同时带官方登录链接和借用确认：%s", async order => {
  hold("reader", "self");
  recordAccess(app, kind, resource, "reader", false, runId, url);
  recordAccess(app, kind, resource, "owner", true, runId);
  drop();
  let finish!: () => void;
  const officialLink = "https://example.test/lender-login";
  registerFixture(async (ctx, show) => {
    show({ url: officialLink, code: "A123" });
    await new Promise<void>((resolve, reject) => {
      finish = resolve;
      ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
    });
    return { user: "demo-lender" };
  });
  run(app.db, "update credential_holds set state='expired' where user_id='owner' and kind=?", kind);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  if (order === "同意后未登录到期") vi.useFakeTimers();
  try {
    const result = gate();
    const ask = await pendingConfirmation();
    expect(ask.ui?.links).toEqual([{ text: "登录授权", url: officialLink }]);
    expect(ask.question).toContain("验证码 A123");
    const loginFirst = order === "登录后同意" || order === "只登录就拒绝";
    if (loginFirst) {
      finish();
      await vi.waitFor(() => expect(credentialHold(app, "owner", kind).state).toBe("logged-in"));
    } else await answerAsk(app, ask.id, { by: "owner", choice: 0 });
    expect(verify).not.toHaveBeenCalled();
    expect(all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
    if (loginFirst) await answerAsk(app, ask.id, { by: "owner", choice: order === "登录后同意" ? 0 : 2 });
    else if (order === "同意后未登录到期") await vi.advanceTimersByTimeAsync(600_000);
    else finish();
    const response = await result;
    if (order === "只登录就拒绝" || order === "同意后未登录到期") {
      expect(response).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
      expect(verify).not.toHaveBeenCalled();
    } else {
      expect(response.execution?.code, JSON.stringify(response)).toBe(0);
      expect(verify).toHaveBeenCalledTimes(1);
    }
  } finally { vi.useRealTimers(); }
});

it("没有近期有权记录的未登录持有人不会收到确认卡或登录链接", async () => {
  hold("reader", "self");
  recordAccess(app, kind, resource, "reader", false, runId, url);
  drop();
  const ownerLogin = vi.fn(waitingLogin);
  registerFixture(ownerLogin);
  run(app.db, "update credential_holds set state='expired' where user_id='owner' and kind=?", kind);
  expect(await gate()).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
  expect(ownerLogin).not.toHaveBeenCalled();
  expect(listAsks(app, { userId: "owner" })).toHaveLength(0);
});

it("缺登录时保留插件动态判定只读的借用", async () => {
  readOnlyCall.mockReturnValue(true);
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const call = ["inspect", "--project", "sample"];
  expect((await gate(call)).execution?.code).toBe(0);
  expect(verify.mock.lastCall?.[1]).toMatchObject({ user: "reader", resource, command: { name, args: call } });
});

it("本人状态未知也要确认和预检，任务同意在同一根运行复用，其他根运行重新问", async () => {
  app.config.credentials.lending = "confirm";
  const first = gate();
  const ask = await pendingConfirmation();
  expect(ask.question).toContain([name, ...args].join(" "));
  await expect(answerAsk(app, ask.id, { by: "reader", choice: 1 })).rejects.toThrow("只有持有人");
  await answerAsk(app, ask.id, { by: "owner", choice: 1 });
  expect((await first).execution.code).toBe(0);
  for (const parentId of [runId, null]) {
    const child = createRun(app, { kind: "ask", spaceId: "personal-reader", title: "继续读取", input: {}, parentId }).id;
    const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId: child, spaceId: "personal-reader", spaces: [], tools: new Set() });
    try {
      const next = gate(args, {}, auth);
      if (parentId) {
        expect((await next).execution.code).toBe(0);
        run(app.db, "update runs set status='done' where id=?", child);
      }
      else {
        await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 2 });
        expect(await next).toMatchObject({ decision: "deny", message: "持有人没同意" });
      }
    } finally { revokeToolToken(auth); }
  }
  expect(verify).toHaveBeenCalledTimes(2);
  expect(all(app.db, "select root from credential_run_grants")).toEqual([{ root: runId }]);
  run(app.db, "update runs set status='done' where id=?", runId);
  expect(all(app.db, "select root from credential_run_grants")).toEqual([]);
});

it.each(["agent", "code"] as const)("聊天结束后，%s 交办的任务同意持续到最后一个运行结束", async (kind) => {
  app.config.credentials.lending = "confirm";
  const tokens: string[] = [];
  function start(kind: "agent" | "code", parentId: string, input = {}) {
    const { id } = createRun(app, { kind, spaceId: "personal-reader", userId: "reader", title: "后台读取", parentId, input });
    run(app.db, "update runs set status='running' where id=?", id);
    const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId: id, spaceId: "personal-reader", spaces: [], tools: new Set() });
    tokens.push(auth);
    return { id, read: () => gate(args, {}, auth) };
  }
  const finish = (id: string) => run(app.db, "update runs set status='done' where id=?", id);
  try {
    const task = start(kind, runId);
    finish(runId);
    const first = task.read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 1 });
    expect((await first).execution.code).toBe(0);
    expect(all(app.db, "select root from credential_run_grants")).toEqual([{ root: task.id }]);
    expect((await task.read()).execution.code).toBe(0);

    const next = kind === "code" ? start("code", runId, { continueFrom: task.id }) : start("agent", task.id);
    finish(task.id);
    expect((await next.read()).execution.code).toBe(0);
    expect(listAsks(app, { userId: "owner" })).toHaveLength(1);

    const other = start(kind, runId);
    const anotherRead = other.read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 2 });
    expect(await anotherRead).toMatchObject({ decision: "deny" });
    finish(next.id);
    expect(all(app.db, "select root from credential_run_grants")).toEqual([]);
    const fresh = start(kind, runId).read();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice: 0 });
    expect((await fresh).execution.code).toBe(0);
    expect(verify).toHaveBeenCalledTimes(4);
  } finally { tokens.forEach(revokeToolToken); }
});

it("auto 对有权限记录的私有持有人等十分钟，超时返回最近的申请链接", async () => {
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  recordAccess(app, kind, resource, "owner", false, runId, url);
  recordAccess(app, kind, resource, "owner", true, runId);
  vi.useFakeTimers();
  try {
    const next = gate();
    const ask = await pendingConfirmation();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await next).toMatchObject({ decision: "deny", message: expect.stringContaining(url) });
    await expect(answerAsk(app, ask.id, { by: "owner", choice: 0 })).rejects.toThrow("失效");
  } finally { vi.useRealTimers(); }
});

it("这一次同意只放行一次，下一次拒绝时垫片以 126 退出并显示申请链接", async () => {
  app.config.credentials.lending = "confirm";
  recordAccess(app, kind, resource, "owner", false, runId, url);
  recordAccess(app, kind, resource, "owner", true, runId);
  for (const choice of [0, 2]) {
    const result = wrapper();
    await answerAsk(app, (await pendingConfirmation()).id, { by: "owner", choice });
    const { code, stdout, stderr } = await result;
    if (choice === 0) expect(code).toBe(0);
    else {
      expect(code).toBe(126);
      expect(stdout).toBe("");
      expect(stderr.toString()).toContain("持有人没同意，可前往 " + url);
    }
  }
});

it("兜底打开后：成员没登录时不预检，提醒他授权并用本人的登录执行；本人的登录不借给他时只提醒", async () => {
  // He has not finished the login omem starts for him.
  login = waitingLogin;
  app.config.credentials.ownerFallback = true;
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(result.notice).toContain("这次用");
  expect(verify).not.toHaveBeenCalled();
  expect(credentialHold(app, "reader", kind).notified.invite).toBeTruthy();
  expect(all(app.db, "select seq from run_events where run_id=? and data like '%兜底%'", runId)).toHaveLength(1);
  // A second command the same day does not ask again.
  const before = all(app.db, "select * from credential_holds where user_id='reader'");
  await gate();
  expect(all(app.db, "select * from credential_holds where user_id='reader'")).toEqual(before);
  // The owner's login is not lent to this member: nothing runs elsewhere, the member is still asked.
  setCredentialSharing(app, "owner", kind, { scope: "self" });
  const kept = await gate();
  expect(kept.execution).toBeUndefined();
  expect(kept.notice).not.toContain("这次用");
});

it("本人在会话里说这一轮用他的登录：成员的只读命令不先试自己的登录，兜底关着也直接用本人的；写命令不受影响", async () => {
  hold("reader", "self");
  app.config.credentials.ownerFallback = false;
  run(app.db, "update runs set output=json_set(output,'$.ownerLogin',json(?)) where id=?", JSON.stringify({ at: new Date().toISOString() }), runId);
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(result.notice).toContain("说了这一轮用他的示例账号");
  expect(verify).not.toHaveBeenCalled();
  expect(credentialHold(app, "reader", kind).notified.invite).toBeUndefined();
  expect(all(app.db, "select seq from run_events where run_id=? and data like '%本人在会话里说这一轮用他的登录%'", runId)).toHaveLength(1);
  const write = await gate(["edit", "--project", "sample"]);
  expect(JSON.stringify(write)).not.toContain("说了这一轮");
});

it("成员借用本人 HOME 的运行：只读命令照旧按出借和兜底处理，有资源预检的在宿主执行并记录实际持有人；写命令没有他的登录就不执行", async () => {
  login = waitingLogin;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    // Fallback off: as in his own run without a login, the resource service decides whether the owner's lends.
    const lent = await gate(args, {}, borrowed);
    expect(lent.execution?.code, JSON.stringify(lent)).toBe(0);
    expect(all(app.db, "select seq from run_events where run_id=? and data like '%发起人缺少有效登录%'", runId)).toHaveLength(1);
    app.config.credentials.ownerFallback = true;
    const result = await gate(args, {}, borrowed);
    expect(result).toMatchObject({ decision: "allow", report: false });
    expect(result.execution?.code).toBe(0);
    expect(result.notice).toContain("这次用");
    // Global options before the subcommand still match the declaration.
    expect((await gate(["--site", "cn", "show", "--project", "sample"], {}, borrowed)).notice).toContain("这次用");
    // A write never runs in the owner's environment the run has: refused, and he is asked to log in.
    const write = await gate(["edit", "--project", "sample"], {}, borrowed);
    expect(write).toMatchObject({ decision: "deny" });
    expect(write.message).toContain("用户没有可用的示例账号登录，这条命令没有执行");
    expect(write.permit).toBeUndefined();
  } finally { revokeToolToken(borrowed); }
});

it("成员借用本人 AI 登录、自己没登录时：写命令不执行、不用本人的登录，提醒他授权", async () => {
  login = waitingLogin;
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    for (const fallback of [false, true]) {
      app.config.credentials.ownerFallback = fallback;
      for (const stream of [false, true]) {
        const result = await gate(["edit", "--project", "sample"], { stream }, borrowed);
        expect(result, JSON.stringify(result)).toMatchObject({ decision: "deny" });
        expect(result.execution).toBeUndefined();
        expect(result.permit).toBeUndefined();
        expect(result.message).toContain("已提醒用户授权");
      }
    }
    expect(credentialHold(app, "reader", kind).notified.invite).toBeTruthy();
    expect(all(app.db, "select action from audit_events where action='credentials.command'")).toHaveLength(0);
    expect(all(app.db, "select seq from run_events where run_id=? and data like '%sample-owner%'", runId)).toHaveLength(0);
  } finally { revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己登录了：读写命令都用他自己的登录在执行器沙箱里跑，结果记到他名下", async () => {
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-reader");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    for (const [argv, stream] of [[["edit", "--project", "sample"], true], [["edit", "--project", "sample"], false], [args, true]] as const) {
      const result = await gate([...argv], { stream }, borrowed);
      expect(result.execution?.code, JSON.stringify(result)).toBe(0);
      expect(result.permit).toBeUndefined();
      const out = JSON.parse(Buffer.from(result.execution.stdout, "base64").toString());
      expect(out).toMatchObject({ args: argv, login: "sample-reader", token: false });
    }
    const events = all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%自己的示例账号运行%'", runId);
    expect(events).toHaveLength(3);
    expect(events.every(e => JSON.parse(e.data).holder === "reader")).toBe(true);
    expect(all(app.db, "select actor from audit_events where action='credentials.command'")).toEqual(Array(3).fill({ actor: "reader" }));
    expect(verify).not.toHaveBeenCalled();
    // His login says he has no access: the outcome is his (recorded under him), the owner's login is not tried.
    writeFileSync(join(home, ".sample", "fixture-denied-url"), "");
    const denied = await gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    expect(denied.execution?.code).toBe(7);
    expect(denied.notice).toContain("没有这个资源的权限，可前往 " + url);
    expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
    expect(knownAccess(app, kind, resource, "owner")).toBeUndefined();
  } finally { revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("短期命令凭据只交给持有人的执行进程，未声明的变量会拒绝执行", async () => {
  drop();
  const supply = vi.fn<NonNullable<import("../packages/plugin-sdk/credential.ts").CredentialCommand["memberCommandEnv"]>>()
    .mockResolvedValue({ FIXTURE_TOKEN: "fixture-reader-access" });
  drop = registerCredential("fixture", { id: "account", name: "示例账号", login,
    provides: { commands: [{ name, loginEnv: ["FIXTURE_TOKEN"], memberCommandEnv: supply }] },
  }, () => ({}), app);
  hold("reader", "self");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(["inspect"], {}, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString())).toMatchObject({ ownCommandLogin: true, otherEnv: false, token: false });
    expect(supply).toHaveBeenCalledWith(expect.objectContaining({ userId: "reader" }), ["inspect"]);
    expect(JSON.stringify(all(app.db, "select detail from audit_events"))).not.toContain("fixture-reader-access");
    const { agentProfileSchema } = await import("../src/core/config.ts");
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
    const scoped = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId,
      spaceId: "personal-reader", spaces: [], tools: new Set(), commandSandbox: { profile, workspace: { ro: [], rw: [] } } });
    try {
      const grant = await gate(["inspect"], { stream: true }, scoped);
      expect(grant.permit).toEqual(expect.any(String));
      expect(JSON.stringify(grant)).not.toContain("fixture-reader-access");
      const response = await fetch(`${app.baseUrl}/api/command-gate/stream/${grant.permit}`, { method: "POST",
        headers: { authorization: "Bearer " + scoped, "content-type": "application/x-omem-stdin" }, body: "" });
      expect(response.status).toBe(200);
      const frames = (await response.text()).trim().split("\n").map(line => JSON.parse(line) as [number, string]);
      const json = frames.filter(([fd]) => fd === 1).map(([, data]) => Buffer.from(data, "base64").toString()).join("");
      expect(JSON.parse(json)).toMatchObject({ ownCommandLogin: true, otherEnv: false, cwd: "/tmp/.omem-executor-tmp" });
    } finally { revokeToolToken(scoped); }
    supply.mockResolvedValueOnce({ FIXTURE_TOKEN: "fixture-reader-access", FIXTURE_OTHER_TOKEN: "private" });
    expect(await gate(["inspect"], {}, borrowed)).toMatchObject({ decision: "deny" });
  } finally { revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己没登录时：对话里的写命令替他发起登录，授权后这段对话接着做", async () => {
  login = waitingLogin;
  const chat = createRun(app, { kind: "ask", spaceId: "personal-reader", title: "示例", input: { conversationId: "conversation-1" } }).id;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId: chat, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    expect(result).toMatchObject({ decision: "deny" });
    expect(result.message).toContain("授权完成后这段对话会自动接着做");
    expect(credentialWaits(app, "reader", kind)).toMatchObject([{ conversationId: "conversation-1", runId: chat, requester: "reader" }]);
    expect(credentialWaits(app, "owner", kind)).toEqual([]);
  } finally { revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己登录了：要审批的写命令批准后用他的登录执行", async () => {
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-reader");
  app.config.security.operationRules = [{ id: "edit", revision: 1, enabled: true, action: "approve", title: "改项目前问本人",
    match: { kind: "command", executable: name, subcommand: ["edit"] }, approval: { approver: "owner", waitSeconds: 30 } }];
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const pending = gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    let ask: ReturnType<typeof listAsks>[number] | undefined;
    for (let i = 0; i < 200 && !ask; i++) {
      ask = listAsks(app, { status: "pending" }).find(a => a.handler === "command-gate");
      if (!ask) await new Promise(r => setTimeout(r, 50));
    }
    await answerAsk(app, ask!.id, { approved: true, by: "owner" });
    const result = await pending;
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString()).login).toBe("sample-reader");
  } finally { revokeToolToken(borrowed); }
});

it("插件在调用时判定只读的命令（readOnlyCall）和声明的只读命令一样走兜底；判定按本人的上下文，判否或出错都不借", async () => {
  login = waitingLogin;
  app.config.credentials.ownerFallback = true;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  const call = ["inspect", "--project", "sample"];
  try {
    expect((await gate(call, {}, borrowed)).notice).toBeUndefined();
    readOnlyCall.mockImplementation(c => c.argv[0] === "inspect");
    const result = await gate(call, {}, borrowed);
    expect(result).toMatchObject({ decision: "allow", report: false });
    expect(result.notice).toContain("这次用");
    expect(readOnlyCall).toHaveBeenLastCalledWith(expect.objectContaining({ command: name, argv: call, member: "reader", runId }), expect.objectContaining({ userId: "owner" }));
    expect((await gate(["edit", "--project", "sample"], {}, borrowed)).notice).toBeUndefined();
    readOnlyCall.mockImplementation(() => { throw new Error("broken"); });
    expect((await gate(call, {}, borrowed)).notice).toBeUndefined();
  } finally { revokeToolToken(borrowed); }
});

it("成员借用本人 HOME 的沙箱运行：兜底时由 omem 用本人的登录执行，不交给执行器拒掉", async () => {
  login = waitingLogin;
  app.config.credentials.ownerFallback = true;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    // The sandboxed wrapper asks for the executor stream: the read-only command runs here instead.
    const result = await gate(args, { stream: true }, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(result.notice).toContain("这次用");
    expect(result.permit).toBeUndefined();
    expect(all(app.db, "select action from audit_events where action='credentials.command'")).toHaveLength(1);
    // A command no credential plugin declares, in the sandbox's executor: the refusal says only declared
    // commands switch to his own login, and how to get one for the rest.
    const { executionPermit } = await import("../src/agents/command-executor.ts");
    const boxed = { app, actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set<string>(),
      commandSandbox: { profile: {}, workspace: { ro: [], rw: [] } } } as unknown as Parameters<typeof executionPermit>[0];
    for (const fallback of [true, false]) {
      app.config.credentials.ownerFallback = fallback;
      expect(() => executionPermit(boxed, borrowed, { command: "gh", args: ["pr", "list"], cwd: "" } as Parameters<typeof executionPermit>[2]))
        .toThrow("凭据插件登记的命令会改用发起人自己的登录运行，gh 不是这类命令");
    }
  } finally { revokeToolToken(borrowed); }
});

it("回答不是 omem 用户的同事：执行器只在本人批准过这一次后才用本人的登录运行插件命令", async () => {
  const { executionPermit } = await import("../src/agents/command-executor.ts");
  const guest = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: null, role: "assistant", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const boxed = { app, actor: "agent", userId: "owner", commandHomeUser: null, role: "assistant", runId, spaceId: "personal", spaces: [], tools: new Set<string>(),
      commandSandbox: { profile: {}, workspace: { ro: [], rw: [] } } } as unknown as Parameters<typeof executionPermit>[0];
    const call = { command: name, args, cwd: app.home } as Parameters<typeof executionPermit>[2];
    expect(() => executionPermit(boxed, guest, call)).toThrow("这一轮在回答不是 omem 用户的同事");
    expect(executionPermit(boxed, guest, call, true)).toEqual(expect.any(String));
    // Commands no credential plugin declares stay refused, approved or not.
    expect(() => executionPermit(boxed, guest, { command: "gh", args: ["pr", "list"], cwd: "" } as Parameters<typeof executionPermit>[2], true)).toThrow("gh 不能用主人的登录运行");
  } finally { revokeToolToken(guest); }
});

it("兜底时本人的登录也没有权限：把申请链接发给发起人，并说明要先登录自己的账号", async () => {
  login = waitingLogin;
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-denied-url"), "");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(args, { stream: true }, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(7);
    expect(result.notice).toContain("也没有这个资源的权限");
    expect(result.notice).toContain("已把申请链接发给");
    const sent = all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '%要申请权限%'");
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain(url);
    expect(sent[0].body).toContain("先在 omem 授权");
  } finally { revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("兜底时先用成员自己的登录；他没权限就预检本人有权限再借用", async () => {
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
  expect(result.notice).toContain("没有这个资源的权限");
});

it.skipIf(!linuxSandbox)("插件没声明的拒绝（报错 JSON 的 message 写着 Permission Denied）也认成没权限：只读命令用本人的登录兜底", async () => {
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied-text"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
  expect(result.notice).toContain("没有这个资源的权限");
});

it.skipIf(!linuxSandbox)("插件的 outcome 认出纯文字的没权限：和声明认出的一样，成员的只读命令用本人的登录兜底，记下申请链接", async () => {
  drop();
  drop = registerCredential("fixture", { id: "account", name: "示例账号", login: (ctx, show) => login(ctx, show), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: (call) => { const m = /没有项目 \S+ 的访问权限，申请：(\S+)/.exec(call.output); return m ? { reason: "denied", applyUrl: m[1] } : null; } }] },
  }, () => ({}), app);
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied-plain"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(knownAccess(app, kind, resource, "reader")).toMatchObject({ allowed: 0, apply_url: "https://example.test/apply-plain" });
  expect(result.notice).toContain("没有这个资源的权限");
});

it("成员的运行说明里写明这些命令用谁的登录由 omem 决定，主人的运行里不写", async () => {
  const { commandLoginNote } = await import("../src/agents/credential-execution.ts");
  expect(commandLoginNote(app, "owner")).toBe("");
  expect(commandLoginNote(app, "reader")).toContain(name);
  expect(commandLoginNote(app, "reader")).not.toContain("接着查");
  app.config.credentials.ownerFallback = true;
  expect(commandLoginNote(app, "reader")).toContain("接着查");
});

it("借用流程先执行调用者的插件判定，拒绝时不预检或借用", async () => {
  const remove = registerCredential("guard", { id: "commands", name: "接口判定", login,
    provides: { commands: [{ name, subcommand: ["show"], judge: (call, ctx) => judge(call, ctx) }] } });
  try {
    judge.mockReturnValue({ action: "deny", reason: "测试目标不可读取" });
    expect(await gate()).toMatchObject({ decision: "deny" });
    expect(judge.mock.calls[0][0]).toMatchObject({ member: "reader", runId, argv: args });
    expect(verify).not.toHaveBeenCalled();
  } finally { remove(); }
});

it("成员的写操作自己没权限（退出码 0 但输出是拒绝也算）：原样重跑时请本人在卡片上批准，批准才用本人的登录执行这一次", async () => {
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const write = ["edit", "--project", "sample"];
  const report = async (code: number) => (await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, code, output: JSON.stringify({ code: "DENIED" }) } })).json();
  const ownerCard = async () => {
    const pending = () => listAsks(app, { userId: "owner", status: "pending" })[0];
    await vi.waitFor(() => expect(pending()?.handler).toBe("credential-owner-write"));
    return pending();
  };
  // Before any refusal the write is the member's own business: nothing is asked.
  expect((await gate(write)).execution).toBeUndefined();
  const refused = await report(0);
  expect(refused.reason).toBe("denied");
  expect(refused.notice).toContain("原样再运行同一条命令");
  expect(refused.notice).not.toContain("本人");
  const pending = gate(write);
  const card = await ownerCard();
  expect(card.question).toContain("用户要执行一条写操作");
  expect(card.question).toContain("edit --project sample");
  // Only the owner decides on his own login.
  await expect(answerAsk(app, card.id, { by: "reader", choice: 0 })).rejects.toThrow("只有本人");
  await answerAsk(app, card.id, { by: "owner", choice: 0 });
  const ran = await pending;
  expect(ran.execution?.code, JSON.stringify(ran)).toBe(0);
  expect(Buffer.from(ran.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(ran.notice).toContain("主人批准");
  expect(ran.notice).not.toContain("本人");
  expect(all(app.db, "select 1 from audit_events where action = 'credentials.owner-write'")).toHaveLength(1);
  // Once: the same command afterwards is the member's own again.
  expect((await gate(write)).execution).toBeUndefined();
  // Refused again, the owner says no: nothing runs.
  await report(7);
  const second = gate(write);
  await answerAsk(app, (await ownerCard()).id, { by: "owner", choice: 1 });
  expect(await second).toMatchObject({ decision: "deny" });
  // Without the fallback setting nothing is asked.
  await report(7);
  app.config.credentials.ownerFallback = false;
  expect((await gate(write)).execution).toBeUndefined();
});

it("本人在命令审批卡上已经同意借出自己的登录：执行时不再发第二张借账号的卡", async () => {
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"), { recursive: true });
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const write = ["edit", "--project", "lend"];
  const ctx = { app, actor: "agent" as const, userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set<string>() };
  // Not refused yet: the gate's card says nothing about lending.
  expect(ownerLendLine(app, ctx, name, write)).toBeNull();
  await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, code: 0, output: JSON.stringify({ code: "DENIED" }) } });
  // Refused on his own login: a card to the owner says approving lends the owner's login for this call.
  expect(ownerLendLine(app, ctx, name, write)).toContain("批准就用你的");
  noteOwnerLent(runId, digest(write));
  const ran = await gate(write);
  expect(ran.execution?.code, JSON.stringify(ran)).toBe(0);
  expect(Buffer.from(ran.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(listAsks(app, { userId: "owner", status: "pending" }).filter((x) => x.handler === "credential-owner-write")).toHaveLength(0);
  // Taken once: lent on another call it is not.
  expect(takeOwnerLent(runId, write)).toBe(false);
});

it("审批卡发给本人时，若这条写命令已因成员自己没权限被拒，这张卡就是借账号的卡：写明借出，只能批这一次，批了不再另问", async () => {
  app.config.credentials.ownerFallback = true;
  const write = ["edit", "--project", "card"];
  await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, code: 0, output: JSON.stringify({ code: "DENIED" }) } });
  app.config.security.operationRules = [{ id: "writes", revision: 1, enabled: true, action: "approve", approval: { waitSeconds: 1 }, match: { kind: "command", executable: name } }];
  try {
    const ctx = { app, actor: "agent" as const, userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set<string>() };
    const held = await commandGate(app, ctx, { command: name, args: write, cwd: ownerHome });
    expect(held.decision, JSON.stringify(held)).toBe("pending");
    const card = listAsks(app, { status: "pending" }).find((x) => x.id === held.askId)!;
    expect(card.question).toContain("批准就用你的");
    expect(card.options.map((o) => o.label)).toEqual(["只这一次"]);
    await answerAsk(app, card.id, { by: "owner", approved: true, choice: 0 });
    await vi.waitFor(() => expect(all(app.db, "select actor, action from audit_events where action = 'operation.approve'")).toHaveLength(1));
    expect(takeOwnerLent(runId, write)).toBe(true);
  } finally { app.config.security.operationRules = []; }
});

it("交回 Agent 的输出是完整的：超过两万字节照样全给，超过上限时只留末尾并在 stderr 说明", async () => {
  login = waitingLogin;
  app.config.credentials.ownerFallback = true;
  const result = await gate(["show", "--project", "sample", "--big", "300000"]);
  expect(result.execution?.code, JSON.stringify(result).slice(0, 500)).toBe(0);
  const stdout = Buffer.from(result.execution.stdout, "base64").toString();
  expect(stdout).toBe("a".repeat(300000) + "end");
  const { collect } = await import("../src/agents/credential-execution.ts");
  const child = spawn(process.execPath, ["-e", 'process.stdout.write("b".repeat(5000) + "tail"); process.stderr.write("warn\\n")']);
  const { execution, output } = await collect(child, new AbortController().signal, 1000);
  expect(Buffer.from(execution.stdout, "base64").toString()).toBe("b".repeat(996) + "tail");
  const stderr = Buffer.from(execution.stderr, "base64").toString();
  expect(stderr.startsWith("warn\n")).toBe(true);
  expect(stderr).toContain("前面的部分没有保留；把结果写进文件再读");
  expect(output).toContain("tail");
});

it.skipIf(!linuxSandbox)("沙箱运行里用发起人自己的登录代跑：和执行器一样用本轮的 /tmp 和 Agent 所在的目录，命令写出的文件留在那里；兜底用别人的登录时仍在一次性目录", async () => {
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-reader");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const privateTmp = mkdtempSync(join(tmpdir(), "credential-tmp-"));
  mkdirSync(join(privateTmp, "w1"));
  writeFileSync(join(privateTmp, "w1", "seen"), "");
  const { agentProfileSchema } = await import("../src/core/config.ts");
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const boxed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(),
    commandSandbox: { profile, workspace: { ro: [], rw: [], privateTmp } } });
  try {
    const result = await gate([...args, "--write", "saved.json"], { stream: true, cwd: "/tmp/w1" }, boxed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString())).toMatchObject({ cwd: "/tmp/w1", files: ["saved.json", "seen"], login: "sample-reader" });
    expect(Buffer.from(result.execution.stderr, "base64").toString()).not.toContain("[omem]");
    expect(readFileSync(join(privateTmp, "w1", "saved.json"), "utf8")).toBe("written");
    // A directory the executor does not show: its own scratch, and the agent is told.
    const elsewhere = await gate(args, { stream: true, cwd: "/data" }, boxed);
    expect(JSON.parse(Buffer.from(elsewhere.execution.stdout, "base64").toString()).cwd).toBe("/tmp/.omem-executor-tmp");
    expect(Buffer.from(elsewhere.execution.stderr, "base64").toString()).toContain("隔离目录");
    // His login has no access: the owner's login answers, in a throwaway directory outside this turn's /tmp.
    writeFileSync(join(home, ".sample", "fixture-denied"), "");
    verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
    const fallback = await gate([...args, "--write", "owner.json"], { stream: true, cwd: "/tmp/w1" }, boxed);
    expect(fallback.execution?.code, JSON.stringify(fallback)).toBe(0);
    const out = JSON.parse(Buffer.from(fallback.execution.stdout, "base64").toString());
    expect(out).toMatchObject({ login: "sample-owner", files: ["owner.json"] });
    expect(out.cwd).not.toBe("/tmp/w1");
    expect(existsSync(join(privateTmp, "w1", "owner.json"))).toBe(false);
    expect(Buffer.from(fallback.execution.stderr, "base64").toString()).toContain("一次性的隔离目录");
  } finally { revokeToolToken(boxed); rmSync(privateTmp, { recursive: true, force: true }); }
});

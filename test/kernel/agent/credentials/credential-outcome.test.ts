import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { expect, it, vi } from "vitest";
import { commandGateDir, gatePaths, withGatePath } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { reportCommandTrouble } from "../../../../src/kernel/agent/commands/command-trouble.ts";
import { checkCredential, credentialHold, inviteCredential, registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { requireCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { applyHostAllowed, classifyFailure, clearDeniedWrite, commandResource, commandWords, credentialOutcome, deniedWrite, executedCommands, troubleLogin } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { credentialWaits } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { knownAccess, whoCan } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { COMMAND_OUTPUT_LIMIT } from "../../../../src/core/util.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const name = "sample-cli", kind = "fixture:login";
const command = { name, readOnly: [{ subcommand: ["show"] }],
  resource: [{ match: { subcommand: ["show"], options: { project: true } }, key: "project:{option.project}" }],
  outcomes: { denied: [{ json: "$.status", equals: 403 }], expired: [{ json: "$.code", equals: "OLD" }, { json: "$.status", equals: 401 }],
    unauthenticated: [{ json: "$.code", equals: "LOGIN" }], applyUrl: "$.links[0]" } };
it("按声明顺序识别整段或最后一行 JSON 对象，缺参数时不产生资源", () => {
  for (const output of ['{\n"status":403,\n"code":"OLD"}', 'log\n{"code":"OLD"}\n{"status":403,"code":"OLD"}\ntrailer']) {
    expect(classifyFailure(command, output).reason).toBe("denied");
  }
  expect(classifyFailure(command, "plain text").reason).toBe("failed");
  for (const rows of ['[{"status":403}]', '[\n  {"status":403}\n]']) {
    expect(classifyFailure(command, rows).reason).toBe("failed");
    expect(classifyFailure(command, rows, true).reason).toBe("failed");
  }
  for (const output of ['# 示例\n{"status":403}\n', '{"status":403}\n{"data":', '查询中\n[\n  {"status":403}\n]']) {
    expect(classifyFailure(command, output, true).reason).toBe("failed");
  }
  expect(commandResource(command, ["show", "--project=a"])).toBe("project:a");
  expect(commandResource(command, ["show", "--project"])).toBeUndefined();
  expect(commandResource(command, ["edit", "--project", "a"])).toBeUndefined();
});

it("认出夹在一行文字里的 JSON，present 只要字段有值就命中", () => {
  const texty = { name, outcomes: { denied: [{ json: "$.permission_url", present: true as const }], applyUrl: "$.permission_url" } };
  const output = '正在获取可筛选字段...\n错误: {"app_id":"1","role_key":"role_x","permission_url":"https://apply.example.com/role_x"} (errno=401, logid=abc)';
  expect(classifyFailure(texty, output)).toEqual({ reason: "denied", applyUrl: "https://apply.example.com/role_x" });
  expect(classifyFailure(texty, '错误: {"app_id":"1","permission_url":""} (errno=500)').reason).toBe("failed");
  expect(classifyFailure(texty, "错误: 超时 (errno=504)").reason).toBe("failed");
  // A message whose wording carries the call's own details: matched by a fixed part of it.
  const worded = { name, outcomes: { denied: [{ json: "$.error.message", contains: "缺少调用权限" }] } };
  expect(classifyFailure(worded, '{"error":{"message":"账号 a 缺少调用权限，服务 demo.svc"}}')).toEqual({ reason: "denied", applyUrl: null });
  expect(classifyFailure(worded, '{"error":{"message":"超时"}}').reason).toBe("failed");
  expect(classifyFailure(worded, '{"error":{"message":{"text":"缺少调用权限"}}}').reason).toBe("failed");
  // A refusal the plugin did not declare, in the error's own message: recognized when the command failed.
  const bare = { name, outcomes: { denied: [{ json: "$.code", equals: "DENIED" }] } };
  const refusal = '{"status":"error","data":null,"error":{"message":"Sample API error: Permission Denied","code":-1}}';
  expect(classifyFailure(bare, refusal, true)).toEqual({ reason: "denied", applyUrl: null });
  expect(classifyFailure(bare, refusal).reason).toBe("failed");
  expect(classifyFailure(bare, '{"success":false,"message":"无访问权限：项目 A"}', true).reason).toBe("denied");
  expect(classifyFailure(bare, '{"error":"access denied for role x"}', true).reason).toBe("denied");
  // Not a refusal: data that holds the words, a message beside no failure, a missing login.
  expect(classifyFailure(bare, '{"logs":[{"message":"open /x: permission denied"}]}', true).reason).toBe("failed");
  expect(classifyFailure(bare, '{"message":"permission denied 的处理办法"}', true).reason).toBe("failed");
  expect(classifyFailure(bare, '{"error":{"message":"Unauthorized: token expired"}}', true).reason).toBe("failed");
  // A whole JSON line still wins over text that wraps another object.
  expect(classifyFailure(command, 'note {"status":403}\n{"code":"OLD"}').reason).toBe("expired");
});

it("通过运行令牌上报本机命令，保留输出和退出码，离线只放行未受规则保护的凭据调用", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  const token = issueToolToken({ userId: "owner", actor: "agent", runId, spaceId: "personal", spaces: [], tools: new Set() });
  const check = vi.fn<NonNullable<CredentialDef["check"]>>()
    .mockResolvedValue({ state: "ok", user: "sample" });
  const drop = await registerCredential("fixture", { id: "login", name: "示例凭据", provides: { commands: [{ ...command, outcome: ({argv}) =>
    argv.at(-1) === "rds" ? {reason:"denied"} : argv.at(-1) === "override" ? {reason:"failed",why:"独立工具登录失败"} : null }] }, check, async login() { return { user: "sample" }; } }, () => ({}), app);
  const dir = join(app.home, "commands");
  mkdirSync(dir);
  const win = process.platform === "win32";
  const file = join(dir, win ? "sample-cli.cjs" : name);
  writeFileSync(file, `#!/usr/bin/env node
const mode = process.argv.at(-1);
if (mode === 'denied') {
  process.stdout.write('a'.repeat(${COMMAND_OUTPUT_LIMIT} + 700) + '\\n', () => {
    console.error(JSON.stringify({ status: 403, code: 'OLD', links: ['https://example.test/apply'] }));
    process.exitCode = 3;
  });
} else if (mode === 'mcp' || mode === 'mcp-unknown' || mode === 'override') {
  console.log('Calling tool...');
  const message = mode === 'mcp-unknown' ? 'unclassified RPC error' : 'query: code=101403, type: AccessForbidden, msg: no fixture.read permission';
  console.log(JSON.stringify({content:[{type:"text",text:JSON.stringify({code:-32603,message})}], isError:true},null,2));
} else if (mode === 'rds') {
  const inner = {ResponseMetadata:{Error:{Code:"NoPermission",Message:"ListTables no permission, please go to apply for permission：https://access.example.test/apply?table=a&op=read"}}};
  console.error(JSON.stringify({status:"error",data:null,error:{message:"API returned error status 400: "+JSON.stringify(inner)}})); process.exitCode = 1;
} else if (mode === 'rows') {
  console.log(JSON.stringify({status:"success",data:[{httpStatus:403,message:"permission denied"}]}));
} else if (mode === 'stream') {
  console.log('ready-out');
  console.error('ready-err');
  process.stdin.once('data', () => { console.log('complete'); process.stdin.destroy(); });
  setTimeout(() => process.exit(9), 3000).unref();
} else if (mode === 'gateway') {
  console.error(JSON.stringify({ status: 401, message: "endpoint refused this request" }));
  process.exitCode = 4;
} else if (mode === 'expired' || mode === 'missing') {
  console.log(JSON.stringify({ code: mode === 'expired' ? 'OLD' : 'LOGIN' }));
  process.exitCode = 4;
} else console.log('sample');
`, { mode: 0o755 });
  if (win) writeFileSync(join(dir, name + ".cmd"), `@"${process.execPath}" "${file}" %*\r\n@exit /b %ERRORLEVEL%\r\n`);
  app.config.security.operationRules = [
    { id: "edit", revision: 1, enabled: true, match: { kind: "command", executable: name, subcommand: ["edit"] }, action: "deny" },
    { id: "list", revision: 1, enabled: true, match: { kind: "command", executable: name, subcommand: ["list"] }, action: "log" },
  ];
  const guarded = commandGateDir(app);
  const paths = gatePaths(app.home);
  function invoke(args: string[], baseUrl = app.baseUrl) {
    const env = withGatePath({ ...process.env, PATH: [dir, process.env.PATH].join(delimiter), OMEM_URL: baseUrl, OMEM_TOKEN: token }, guarded);
    return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [paths.script, name, ...args], { env, windowsHide: true });
      let out = "", err = "";
      function respond() {
        if (out.includes("ready-out") && err.includes("ready-err") && !child.stdin.writableEnded) child.stdin.end("continue\n");
      }
      child.stdout.setEncoding("utf8").on("data", s => { out += s; respond(); });
      child.stderr.setEncoding("utf8").on("data", s => { err += s; respond(); });
      child.once("error", reject);
      child.once("close", code => resolve({ code, out, err }));
    });
  }
  try {
    const streamed = await invoke(["show", "--project", "stream"]);
    expect(streamed).toMatchObject({ code: 0, out: expect.stringContaining("complete"), err: expect.stringContaining("ready-err") });
    const result = await invoke(["show", "--project", "denied"]);
    expect(result.code).toBe(3);
    expect(result.out.trim()).toHaveLength(COMMAND_OUTPUT_LIMIT + 700);
    expect(result.err).toContain("[omem] 没有这个资源的权限");
    expect(await whoCan(app, "owner", runId, "project:denied", kind)).toMatchObject({ denied: [{ name: "本人" }], applyUrl: "https://example.test/apply" });
    const piped = await invoke(["show", "--project", "mcp"]);
    expect(piped.code).toBe(0); // The wrapper preserves the shell's exit code but records an actual denial.
    expect(piped.err).toContain("没有这个资源的权限");
    expect(executedCommands(runId, name, ["show","--project","mcp"])[0]?.reason).toBe("denied");
    expect(await all(app.db,"select allowed from credential_access where resource=?", "project:mcp")).toEqual([]);
    const rds = await invoke(["show", "--project", "rds"]);
    expect(rds.code).toBe(1);
    expect(rds.err).toContain("https://access.example.test/apply?table=a&op=read");
    expect((await whoCan(app, "owner", runId, "project:rds", kind)).applyUrl).toBe("https://access.example.test/apply?table=a&op=read");
    for(const mode of ["mcp-unknown", "override"]) {
      await invoke(["show", "--project", mode]);
      expect(await all(app.db,"select allowed from credential_access where resource=?", "project:"+mode)).toEqual([]);
    }
    await invoke(["show", "--project", "rows"]);
    expect((await whoCan(app, "owner", runId, "project:rows", kind)).allowed).toHaveLength(1);
    expect((await invoke(["show", "--project", "ok"])).code).toBe(0);
    expect((await whoCan(app, "owner", runId, "project:ok", kind)).allowed).toHaveLength(1);
    await checkCredential(app, "owner", kind, { remind: false });
    check.mockClear();
    // The same endpoint rejecting two calls doesn't invalidate the shared login.
    for (let i = 0; i < 2; i++) {
      const refused = await invoke(["show", "--project", "gateway"]);
      expect(refused.code).toBe(4);
      expect(refused.err).toContain("endpoint refused this request");
      expect(refused.err).not.toContain("[omem] 登录过期");
    }
    expect(check).toHaveBeenCalledTimes(2);
    expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
    // A broken probe isn't confirmation of health or expiry, even with a prior healthy cache.
    check.mockRejectedValueOnce(new Error("status probe offline"));
    const unknown = await invoke(["show", "--project", "gateway"]);
    expect(unknown.code).toBe(4);
    expect(unknown.err).toContain("endpoint refused this request");
    expect(unknown.err).not.toContain("登录有效");
    expect((await credentialHold(app, "owner", kind)).state).toBe("logged-in");
    expect(await all(app.db, "select id from notifications where user_id='owner'")).toHaveLength(0);
    expect(await credentialWaits(app, "owner", kind)).toHaveLength(0);
    for (const reason of ["expired", "missing"] as const) {
      check.mockResolvedValueOnce({ state: reason });
      expect((await invoke(["show", "--project", reason])).code).toBe(4);
      expect(await credentialHold(app, "owner", kind)).toMatchObject({ state: "expired", notified: { expired: expect.any(String) } });
    }
    expect(await all(app.db, "select id from notifications where user_id='owner' and title like '%登录过期%'")).toHaveLength(1);
    expect((await invoke(["edit"])).code).toBe(126);
    expect((await invoke(["edit"], "http://127.0.0.1:1")).code).toBe(126);
    for (const url of [app.baseUrl, "http://127.0.0.1:1"]) {
      expect((await invoke(["--site", "list", "edit"], url)).code).toBe(126);
    }
    expect((await invoke(["--site", "cn", "list"])).code).toBe(0);
    expect((await invoke(["--site", "cn", "list"], "http://127.0.0.1:1")).code).toBe(126);
    expect((await invoke(["--site=cn", "list"], "http://127.0.0.1:1")).code).toBe(126);
    expect((await invoke(["show"], "http://127.0.0.1:1")).code).toBe(0);
    const api = await server.inject({ method: "POST", url: "/api/credentials/outcome", payload: { command: name, args: [], code: 0, output: "" } });
    expect(api.statusCode).toBe(401);
    drop();
    app.config.security.operationRules = [];
    expect(commandGateDir(app)).toBeNull();
    expect(existsSync(join(paths.guarded, name))).toBe(false);
  } finally { drop(); await revokeToolToken(token); await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("shows a call by its subcommand words, without option values", () => {
  expect(commandWords(["--site", "cn", "--as", "user", "--json", "order-rpc", "svc", "order-detail", "--app-id", "1001"])).toEqual(["order-rpc", "svc"]);
  expect(commandWords(["--json", "config", "get", "ns", "--region", "CN"])).toEqual(["config", "get"]);
  expect(commandWords(["show", "--project", "alpha"])).toEqual(["show"]);
  expect(commandWords(["--profile", "work"])).toEqual(["work"]);
  expect(commandWords(["run", "--", "--site", "x"])).toEqual(["run"]);
});

it("takes the apply link from the first of several declared places that holds one", () => {
  const several = { ...command, outcomes: { ...command.outcomes, applyUrl: ["$.links[0]", "$.body.data.apply_url"] } };
  const denied = (extra: object) => JSON.stringify({ status: 403, ...extra });
  expect(classifyFailure(several, denied({ links: ["https://apply.example.com/a"] })).applyUrl).toBe("https://apply.example.com/a");
  expect(classifyFailure(several, denied({ body: { data: { apply_url: "https://apply.example.com/b" } } })).applyUrl).toBe("https://apply.example.com/b");
  expect(classifyFailure(several, denied({ links: ["not a link"], body: { data: { apply_url: "https://apply.example.com/c" } } })).applyUrl).toBe("https://apply.example.com/c");
  expect(classifyFailure(several, denied({})).applyUrl).toBeNull();
});

it("没权限的申请提醒：每个资源的链接各发一次", async () => {
  const app = await testApp();
  await createUser(app, { id: "reader", name: "用户" });
  const drop = await registerCredential("fixture", { id: "login", name: "示例", login: async () => ({ user: "sample" }), provides: { commands: [{ name }] } });
  const sent = () => all<{ body: string }>(app.db, "select body from notifications where user_id='reader' order by at");
  try {
    const method = requireCredential(kind);
    for (const svc of ["a", "b", "b"])
      await inviteCredential(app, "reader", method, "denied", { command: `${name} show ${svc}`, applyUrl: `https://apply.example.com/${svc}` });
    expect(await sent()).toHaveLength(2);
    expect((await sent())[0]!.body).toContain("https://apply.example.com/a");
  } finally { drop(); app.db.close(); }
});

it("失败指向插件的另一个凭据时，过期和登录提醒落在那个凭据上，命令自己的登录不动", async () => {
  const app = await testApp();
  const second = { name, outcomes: {
    unauthenticated: [{ json: "$.code", equals: "LOGIN" }, { json: "$.code", equals: "SESSION", credential: "session" }],
    expired: [{ json: "$.code", equals: "SESSION_OLD", credential: "session" }] } };
  expect(classifyFailure(second, '{"code":"SESSION"}')).toEqual({ reason: "unauthenticated", applyUrl: null, credential: "session" });
  expect(classifyFailure(second, '{"code":"LOGIN"}')).toEqual({ reason: "unauthenticated", applyUrl: null });
  await expect(() => registerCredential("fixture", { id: "bad", name: "示例", login: async () => ({ user: "x" }),
    provides: { commands: [{ name, outcomes: { denied: [{ json: "$.code", equals: "X", credential: "session" }] } }] } })).rejects.toThrow();
  const checkLogin = vi.fn(async () => ({ state: "expired" as const }));
  const checkSession = vi.fn<NonNullable<CredentialDef["check"]>>()
    .mockResolvedValueOnce({ state: "ok", user: "sample" })
    .mockResolvedValueOnce({ state: "missing" });
  const dropLogin = await registerCredential("fixture", { id: "login", name: "示例凭据", provides: { commands: [second] }, check: checkLogin, async login() { return { user: "sample" }; } }, () => ({}), app);
  const dropSession = await registerCredential("fixture", { id: "session", name: "示例会话", provides: {}, check: checkSession, async login() { return { user: "sample" }; } }, () => ({}), app);
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  try {
    const call = { command: name, args: ["show"], code: 4, output: '{"code":"SESSION"}' };
    const healthy = await credentialOutcome(app, "owner", runId, call);
    expect(healthy.reason).toBe("failed");
    expect(checkSession).toHaveBeenCalledTimes(1);
    expect(checkLogin).not.toHaveBeenCalled();
    expect(await all(app.db, "select id from notifications")).toHaveLength(0);
    const result = await credentialOutcome(app, "owner", runId, call);
    expect(result).toMatchObject({ reason: "unauthenticated", login: { kind: "fixture:session" } });
    expect(result).not.toHaveProperty("credential");
    expect((await credentialHold(app, "owner", "fixture:session")).state).toBe("expired");
    expect((await credentialHold(app, "owner", kind)).state).not.toBe("expired");
    // A reference to an unregistered second login must never expire the primary one.
    dropSession();
    expect(await credentialOutcome(app, "owner", runId, call)).toMatchObject({ reason: "failed" });
    expect(checkLogin).not.toHaveBeenCalled();
    expect((await credentialHold(app, "owner", kind)).state).not.toBe("expired");
    // The lookup used to choose a candidate alone is not confirmation of the failed identity.
    expect(troubleLogin(requireCredential(kind), { reason: "unauthenticated", credential: "other" }).kind).toBe(kind);
    expect(troubleLogin(requireCredential(kind), { reason: "denied", credential: "session" }).kind).toBe(kind);
  } finally { dropSession(); dropLogin(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});


it("通用认证失败只复用之前证实的登录规则，不采用相同文本的权限规则，也不凭 401 判过期", async () => {
  const app = await testApp();
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "auth regression", input: {} })).id;
  const check = vi.fn<NonNullable<CredentialDef["check"]>>().mockResolvedValue({ state: "ok", user: "sample" });
  const drop = await registerCredential("fixture", { id: "login", name: "示例", provides: { commands: [{ name }] }, check,
    async login() { return { user: "sample" }; } }, () => ({}), app);
  try {
    const call = (output: string, code = 1) => credentialOutcome(app, "owner", runId, { command: name, args: ["show"], code, output });
    const insert = (id: string, kindName: string, hits: number) => run(app.db,
      "insert into learned_command_troubles(id,plugin,program,words,kind,pattern,excerpt,run_id,evidence,created_at,confirmed_at,hits) values(?,?,?,?,?,?,?,?,?,?,?,?)",
      id, kind, name, "show", kindName, "not authenticated", "not authenticated", runId, "proved fixture", new Date().toISOString(), new Date().toISOString(), hits);
    await insert("wrong", "denied", 7);
    const auth = JSON.stringify({ status: "error", error: { code: "AUTH_REQUIRED", message: "Not authenticated" } });
    expect(await call(auth)).toMatchObject({ reason: "failed", notice: expect.stringContaining("未通过认证") });
    expect(check).not.toHaveBeenCalled();
    await insert("confirmed", "unauthenticated", 0);
    expect(await call(auth)).toMatchObject({ reason: "failed", notice: expect.stringContaining("是有效的") });
    expect(check).toHaveBeenCalledTimes(1);
    expect((await credentialHold(app, "owner", kind)).state).not.toBe("expired");
    for (const n of [404,429,503]) expect((await call(JSON.stringify({ok:false,error:{statusCode:n,message:"Not authenticated"}}))).reason).toBe("failed");
    expect((await call("[omem] 命令隔离环境准备失败：not authenticated",126)).reason).toBe("failed");
    expect(check).toHaveBeenCalledTimes(1);
    expect(await all(app.db, "select id,hits from learned_command_troubles order by id")).toEqual([{id:"confirmed",hits:1},{id:"wrong",hits:7}]);
  } finally { drop(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});


it("未声明资源的成员查询返回新式拒绝时展示原因，不用另一账号重跑", async () => {
  const app = await testApp();
  await createUser(app, { id: "reader", name: "读者" });
  const runId = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal", title: "query", input: {} })).id;
  const drop = await registerCredential("fixture", { id:"login", name:"示例", provides:{commands:[{ name,readOnly:[{subcommand:["show"]}] }]},
    async login() { return {user:"sample"}; } });
  try {
    const args = ["show"];
    const output = JSON.stringify({isError:true, content:[{type:"text",text:JSON.stringify({code:"NoPermission",apply_url:"https://example.test/apply"})}]});
    const r = await credentialOutcome(app,"reader",runId,{command:name,args,code:0,output});
    expect(r).toMatchObject({reason:"failed",applyUrl:"https://example.test/apply",notice:expect.stringContaining("没有这个资源的权限")});
    expect(r.unrecognized).toBeUndefined();
    expect(executedCommands(runId,name,args)[0]?.reason).toBe("denied");
    expect(await all(app.db,"select allowed from credential_access")).toEqual([]);
  } finally { drop(); app.db.close(); rmSync(app.home,{recursive:true,force:true}); }
});


it("插件报告拒绝时，含糊的查询提示核对参数，不登记为下一次请本人批准的写入", async () => {
  const app = await testApp();
  app.config.credentials.ownerFallback = true;
  await createUser(app, { id: "reader", name: "读者" });
  const drop = await registerCredential("fixture", { id: "login", name: "示例", provides: { commands: [{
    ...command, describe: ({ argv }) => argv.includes("edit") ? { op: "edit", effect: "write" }
      : argv.includes("detail") ? { op: "detail", effect: "read" } : null,
  }] }, async login() { return { user: "sample" }; } }, () => ({}), app);
  const url = "https://access.example.test/apply";
  const output = JSON.stringify({ status: 403, links: [url] });
  const split = ["--site", "cn", "show", "--project", "demo"];
  const write = [...split, "edit"];
  try {
    for (const userId of ["reader", "owner"]) {
      const runId = (await createRun(app, { userId, kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
      const submit = (args: string[], text = output) => credentialOutcome(app, userId, runId, { command: name, args, code: 1, output: text });
      for (const args of [split, [...split, "detail"], ["--site", "cn", "show"], ["show", "--project=a", "--project=b"]]) {
        const result = await submit(args);
        expect(result).toMatchObject({ reason: "denied", applyUrl: url, notice: expect.stringContaining("有歧义") });
        expect(result.notice).not.toMatch(/写操作|请他批准/);
        expect(deniedWrite(userId, kind, name, args)).toBe(false);
      }
      expect((await submit(split, '{"ok":false,"error":"Access denied"}')).notice).toContain("有歧义");
      expect(deniedWrite(userId, kind, name, split)).toBe(false);
      expect((await submit(["--site=cn", "show", "--project", "demo"])).notice).toBeUndefined();
      const confirmedWrite = await submit(write);
      expect(deniedWrite(userId, kind, name, write)).toBe(userId === "reader");
      if (userId === "reader") expect(confirmedWrite.notice).toContain("这是写操作");
    }
  } finally {
    clearDeniedWrite("reader", kind, name, write);
    drop();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it("同一命令按结果到达顺序处理，慢插件不能把早先的失败变成最新执行或覆盖较新的权限", async () => {
  const app = await testApp();
  app.config.credentials.lending = "off";
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  const ctx = { app, actor: "agent" as const, userId: "owner", runId, commandHomeUser: "owner", spaceId: "personal", spaces: null, tools: null };
  const args = (project: string) => ["show", "--project", project];
  const access = (project: string) => knownAccess(app, kind, "project:" + project, "owner");
  const submit = (project: string, code: number) => credentialOutcome(app, "owner", runId, { command: name, args: args(project), code,
    output: code === 7 ? "Error: Access denied" : code ? "request rejected" : '{"ok":true}' });
  const report = (project: string) => reportCommandTrouble(ctx, { command: name, args: args(project), kind: "denied", why: "无权查看" });
  let pause: (() => Promise<void>) | undefined;
  const duringHook = async <T>(start: () => Promise<T>, meanwhile: () => Promise<unknown>) => {
    let release!: () => void;
    const entered = new Promise<void>(ready => {
      pause = () => new Promise<void>(resume => { pause = undefined; release = resume; ready(); });
    });
    const first = start();
    await Promise.race([entered, first.then(() => { throw new Error("尚未进入插件就结束了"); })]);
    try { await meanwhile(); } finally { release(); }
    return first;
  };
  const holdFirst = (project: string, code: number, meanwhile: () => Promise<unknown>) => duringHook(() => submit(project, code), meanwhile);
  const drop = await registerCredential("fixture", { id: "login", name: "示例", login: async () => ({ user: "sample" }),
    precheck: async () => ({ allowed: true, verifiedRead: true as const }),
    provides: { commands: [{ ...command,
      describe: async ({ argv }) => {
        if (argv.at(-1) === "review") await pause?.();
        return argv.at(-1) === "dynamic" ? { op: "sample.show", dynamic: true, effect: "read" as const, resource: "project:dynamic" } : null;
      },
      outcome: async call => {
        await pause?.();
        return call.reported || call.code === 9 ? { reason: "denied" as const } : call.code === 0 ? { reason: "ok" as const } : null;
      },
    }] } }, () => ({}), app);
  try {
    for (const [project, code] of [["dynamic", 7], ["unknown", 4], ["refusal", 9]] as const) {
      const old = await holdFirst(project, code, () => submit(project, 0));
      expect.soft(old.notice ?? "").not.toContain("execution_id=");
      expect.soft(old.executionId).toBeUndefined();
      expect.soft(old.reason).not.toBe("denied");
      expect.soft(executedCommands(runId, name, args(project))[0]?.code).toBe(0);
      await expect.soft(report(project)).rejects.toThrow("成功");
      expect.soft((await access(project))?.allowed).toBe(project === "dynamic" ? undefined : 1);
    }
    // The report was accepted and the plugin gave its verdict. A fresh result arrives during the final description.
    await submit("review", 4);
    const last = executedCommands(runId, name, args("review"))[0]!;
    last.reported = true;
    const reviewed = await duringHook(() => credentialOutcome(app, "owner", runId, last, true, false,
      { reason: "denied", reportOf: last.executionId, applyUrl: null }, last.at), () => submit("review", 0));
    expect(reviewed.reason).toBe("failed");
    expect(reviewed).not.toHaveProperty("reportOf");
    expect((await access("review"))?.allowed).toBe(1);
    await holdFirst("reversed", 0, () => submit("reversed", 9));
    expect.soft((await access("reversed"))?.allowed).toBe(0);
    const independent = await holdFirst("first", 9, () => submit("other", 0));
    expect(independent.reason).toBe("denied");
    expect((await access("first"))?.allowed).toBe(0);
    expect((await access("other"))?.allowed).toBe(1);
    const evicted = await holdFirst("old", 4, async () => { for (let i = 0; i < 8; i++) await submit("other-" + i, 0); });
    expect.soft(evicted.notice ?? "").not.toContain("execution_id=");
    expect.soft(executedCommands(runId, name, args("old"))).toEqual([]);
    expect(executedCommands(runId)).toHaveLength(8);
  } finally { drop(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("未识别的错误 envelope 不算成功，仍保留上报和学习入口", async () => {
  const app = await testApp();
  const drop = await registerCredential("fixture", { id: "login", name: "示例", provides: { commands: [{ name }] },
    async login() { return { user: "sample" }; } });
  try {
    for (const [code, payload] of [[1, {status:"error", error:{message:"unclassified upstream failure"}}], [0, {isError:true,content:[] }]] as const) {
      const runId = (await createRun(app, { userId:"owner", kind:"ask", spaceId:"personal", title:"unknown", input:{} })).id;
      const result = await credentialOutcome(app, "owner", runId, { command:name, args:["show"], code, output:JSON.stringify(payload) });
      expect(result).toMatchObject({ reason:"failed", unrecognized:true, notice:expect.stringContaining("report_command_trouble") });
      expect(executedCommands(runId,name)[0]?.reason).toBe("failed");
    }
  } finally { drop(); app.db.close(); rmSync(app.home,{recursive:true,force:true}); }
});

it("an application link read from output only points where the plugin says applications are made", () => {
  expect(applyHostAllowed({}, "https://anywhere.example.test/x")).toBe(true);
  const command = { outcomes: { applyHosts: ["apply.example.test", "*.example.org"] } };
  expect(applyHostAllowed(command, "https://apply.example.test/req?id=1")).toBe(true);
  expect(applyHostAllowed(command, "https://team.example.org/a")).toBe(true);
  expect(applyHostAllowed(command, "https://example.org/a")).toBe(false);
  expect(applyHostAllowed(command, "https://apply.example.test.attacker.invalid/x")).toBe(false);
  expect(applyHostAllowed(command, "https://notexample.org/a")).toBe(false);
});

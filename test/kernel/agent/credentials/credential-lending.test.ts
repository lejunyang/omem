import { name, kind, args, resource, url, app, server, token, runId, ownerHome, drop, linuxSandbox, check, judge, verify, readOnlyCall, login, waitingLogin, hold, registerFixture, gate, setLogin, setDrop } from "./execution-fixture.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGate } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { executedCommands } from "../../../../src/kernel/agent/commands/command-record.ts";
import { ownerLendLine } from "../../../../src/kernel/agent/credentials/credential-execution.ts";
import { knownAccess, recordAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { credentialHold, inviteCredential, registerCredential, setCredentialSharing, startCredentialLogin } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialWaits } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";

it("兜底打开后：成员没登录时不预检，用本人的登录执行，不提醒他；本人的登录不借给他时才提醒", async () => {
  // He has not finished the login omem starts for him.
  setLogin(waitingLogin);
  app.config.credentials.ownerFallback = true;
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(result.notice).toContain("这次用");
  expect(result.notice).not.toContain("提醒");
  expect(verify).not.toHaveBeenCalled();
  // The owner's login answered: he hears nothing about his own.
  expect((await credentialHold(app, "reader", kind)).notified).toEqual({});
  expect(await all(app.db, "select id from notifications where user_id='reader'")).toHaveLength(0);
  expect(await all(app.db, "select seq from run_events where run_id=? and data like '%兜底%'", runId)).toHaveLength(1);
  // The owner's login is not lent to this member: nothing runs elsewhere, the member is still asked.
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  const kept = await gate();
  expect(kept.execution).toBeUndefined();
  expect(kept.notice).not.toContain("这次用");
  expect(kept.notice).toContain("已提醒他授权");
  expect((await credentialHold(app, "reader", kind)).notified).toHaveProperty("invite");
});

it("只读查询按出借范围用本机的短期登录，成员回调和写操作不拿这份凭据", async () => {
  drop();
  const member = vi.fn(async () => ({ FIXTURE_TOKEN: "fixture-reader-access" }));
  const machine = vi.fn<NonNullable<import("../../../../packages/plugin-sdk/credential.ts").CredentialCommand["ownerCommandEnv"]>>()
    .mockResolvedValue({ FIXTURE_TOKEN: "fixture-machine-access" });
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], loginEnv: ["FIXTURE_TOKEN"],
      memberCommandEnv: member, ownerCommandEnv: machine }] },
  }, () => ({}), app));
  app.config.credentials.ownerFallback = true;
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString())).toMatchObject({ machineLogin: true, ownCommandLogin: false, token: false });
  expect(machine).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), args);
  expect(member).not.toHaveBeenCalled();
  expect(JSON.stringify([result, await all(app.db, "select detail from audit_events"), await all(app.db, "select data from run_events")])).not.toContain("fixture-machine-access");
  machine.mockResolvedValueOnce({ FIXTURE_OTHER_TOKEN: "private" });
  expect((await gate()).execution).toBeUndefined();
  await gate(["edit"]);
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  expect((await gate()).execution).toBeUndefined();
  expect(machine).toHaveBeenCalledTimes(2);
  const ownId = (await createRun(app, { userId:"owner", kind:"ask", spaceId:"personal", title:"查询", input:{} })).id;
  const own = issueToolToken({actor:"agent", userId:"owner", commandHomeUser:"owner", runId:ownId, spaceId:"personal", spaces:[], tools:new Set()});
  try {
    const direct = await gate(args, {}, own);
    expect(direct.execution?.code, JSON.stringify(direct)).toBe(0);
    expect(JSON.parse(Buffer.from(direct.execution.stdout, "base64").toString()).machineLogin).toBe(true);
    await gate(["edit"], {}, own);
    expect(machine).toHaveBeenCalledTimes(3);
  } finally { await revokeToolToken(own); }
});

it.each([false, true])("本人短期凭据先复核旧拒绝，缺登录时按设置借用，不能直接交给垫片（动态查询 %s）", async dynamic => {
  drop();
  const scope = dynamic ? "query:sample" : resource;
  const machine = vi.fn(async () => ({ FIXTURE_TOKEN: "fixture-machine-access" }));
  const member = vi.fn(async () => ({ FIXTURE_TOKEN: "fixture-reader-access" }));
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], loginEnv: ["FIXTURE_TOKEN"],
      resource: [{ key: "project:{option.project}", match: {} }], memberCommandEnv: member, ownerCommandEnv: machine,
      describe: dynamic ? () => ({ op: "inspect", effect: "read", dynamic: true, resource: scope }) : undefined }] },
  }, () => ({}), app));
  const id = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查询", input: {} })).id;
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId: id, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    await recordAccess(app, kind, scope, "owner", false, id);
    await run(app.db, "update credential_access set observed_at=? where user_id=? and kind=?", new Date(Date.now() - 360_000).toISOString(), "owner", kind);
    verify.mockResolvedValue({ allowed: true, verifiedRead: true });
    const fresh = await gate(args, {}, owner);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }),
      { resource: scope, user: "owner", command: dynamic ? { name, args } : undefined });
    expect(fresh.execution?.code, JSON.stringify(fresh)).toBe(0);
    expect(JSON.parse(Buffer.from(fresh.execution.stdout, "base64").toString()).machineLogin).toBe(true);
    await run(app.db, "update credential_holds set state='missing' where user_id=? and kind=?", "owner", kind);
    const missing = await gate(args, {}, owner);
    expect(missing).toMatchObject({ decision: "deny", message: expect.stringContaining("没有可用的示例账号登录") });
    expect(machine).toHaveBeenCalledOnce();
    expect(member).not.toHaveBeenCalled();
    if (!linuxSandbox) return;
    await hold("reader", "all");
    verify.mockClear();
    const lent = await gate(args, {}, owner);
    expect(lent.execution?.code, JSON.stringify(lent)).toBe(0);
    expect(JSON.parse(Buffer.from(lent.execution.stdout, "base64").toString()).ownCommandLogin).toBe(true);
    expect(verify.mock.calls.map(([ctx, req]) => [ctx.userId, req.user, req.resource, req.command])).toEqual(
      (dynamic ? ["owner", "reader"] : ["owner"]).map(target => ["reader", target, scope, { name, args }]));
    expect(machine).toHaveBeenCalledOnce();
    expect(member).toHaveBeenCalledOnce();
  } finally { await revokeToolToken(owner); }
});

it("本人在会话里说这一轮用他的登录：成员的只读命令不先试自己的登录，兜底关着也直接用本人的；写命令不受影响", async () => {
  await hold("reader", "self");
  app.config.credentials.ownerFallback = false;
  await run(app.db, "update runs set output=json_set(output,'$.ownerLogin',json(?)) where id=?", JSON.stringify({ at: new Date().toISOString() }), runId);
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(result.notice).toContain("说了这一轮用他的示例账号");
  expect(verify).not.toHaveBeenCalled();
  expect((await credentialHold(app, "reader", kind)).notified.invite).toBeUndefined();
  expect(await all(app.db, "select seq from run_events where run_id=? and data like '%本人在会话里说这一轮用他的登录%'", runId)).toHaveLength(1);
  const write = await gate(["edit", "--project", "sample"]);
  expect(JSON.stringify(write)).not.toContain("说了这一轮");
});

it("成员借用本人 HOME 的运行：只读命令照旧按出借和兜底处理，有资源预检的在宿主执行并记录实际持有人；写命令没有他的登录就不执行", async () => {
  setLogin(waitingLogin);
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    // Fallback off: as in his own run without a login, the resource service decides whether the owner's lends.
    const lent = await gate(args, {}, borrowed);
    expect(lent.execution?.code, JSON.stringify(lent)).toBe(0);
    expect(await all(app.db, "select seq from run_events where run_id=? and data like '%发起人缺少有效登录%'", runId)).toHaveLength(1);
    expect((await credentialHold(app, "reader", kind)).notified).toEqual({});
    app.config.credentials.ownerFallback = true;
    const result = await gate(args, {}, borrowed);
    expect(result).toMatchObject({ decision: "allow", report: false });
    expect(result.execution?.code).toBe(0);
    expect(result.notice).toContain("这次用");
    credentialCommand(name, args)!.command.lead = ["--site="];
    expect((await gate(["--site", "cn", "show", "--project", "sample"], {}, borrowed)).notice).toContain("这次用");
    // A write never runs in the owner's environment the run has: refused, and he is asked to log in.
    const write = await gate(["edit", "--project", "sample"], {}, borrowed);
    expect(write).toMatchObject({ decision: "deny" });
    expect(write.message).toContain("用户没有可用的示例账号登录，这条命令没有执行");
    expect(write.permit).toBeUndefined();
  } finally { await revokeToolToken(borrowed); }
});

async function checkOwnerLoan(argv: string[], borrowed: boolean) {
  const result = await gate(argv);
  expect(result.status).toBe(200);
  const holders = executedCommands(runId, name, argv).map(call => call.holder);
  const code = result.execution ? result.execution.code : "未执行";
  expect.soft({ holders, code }, argv.join(" ")).toEqual(borrowed ? { holders: ["owner"], code: 0 } : { holders: [], code: "未执行" });
}

it("成员缺登录时，歧义前缀不能自动借本人登录，完整参数或插件认定的查询仍可借", async () => {
  app.config.credentials.ownerFallback = true;
  const command = credentialCommand(name, args)!.command;
  const exact = ["--region", "demo", "inspect"];
  command.readOnly!.push({ args: exact });
  command.describe = ({ argv }) => argv.at(-1) === "status" ? { op: "sample.status", effect: "read" } : null;
  for (const argv of [["--site", "show", "edit"], ["--json", "edit", "show"], ["--", "edit", "show"],
    ["--", "--site", "show"], ["--unknown", "show"], [...args, "--project", "other"]])
    await checkOwnerLoan(argv, false);
  for (const argv of [["--site=cn", "show"], ["--", "show"], exact, ["--region", "demo", "status"], [...args, "--project=sample"]])
    await checkOwnerLoan(argv, true);
  expect(verify).not.toHaveBeenCalled();
});

it("条件资源不确定时不能退回无资源兜底，旧只读回调也要遵守已有的拒绝", async () => {
  app.config.credentials.ownerFallback = true;
  const command = credentialCommand(name, args)!.command;
  const argv = ["--site", "cn", ...args];
  command.resource = [{ match: { subcommand: ["show"] }, key: "project:{option.project}" }];
  verify.mockResolvedValue({ allowed: false });
  await recordAccess(app, kind, resource, "owner", false, runId);
  command.describe = () => ({ op: "sample.query", effect: "read" });
  await checkOwnerLoan(argv, false);
  command.describe = undefined;
  command.readOnly = [{ args: argv }];
  await checkOwnerLoan(argv, false);
  command.readOnly = [];
  readOnlyCall.mockReturnValue(true);
  await checkOwnerLoan(argv, false);
  await checkOwnerLoan(args, false);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(0);
  expect(verify).not.toHaveBeenCalled();
});

it("凭据声明区分带值选项和开关，只读条件里同名选项的值必须一致", async () => {
  app.config.credentials.ownerFallback = true;
  drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login,
    provides: { commands: [{ name, lead: ["--site=", "--json"], state: [".sample"],
      readOnly: [{ subcommand: ["show"] }, { subcommand: ["request"], options: { method: "GET" } }] }] },
  }, () => ({}), app));
  for (const argv of [["--site", "show", "edit"], ["--json", "edit", "show"], ["request", "--method", "POST", "--method=GET"],
    ["request", "--method=GET", "--method", "POST"]])
    await checkOwnerLoan(argv, false);
  for (const argv of [["--site", "cn", "--json", "show"], ["--json", "show"], ["request", "--method=GET", "--method", "GET"]])
    await checkOwnerLoan(argv, true);
});

it("成员借用本人 AI 登录、自己没登录时：写命令不执行、不用本人的登录，提醒他授权", async () => {
  setLogin(waitingLogin);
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
    expect((await credentialHold(app, "reader", kind)).notified.invite).toBeTruthy();
    expect(await all(app.db, "select action from audit_events where action='credentials.command'")).toHaveLength(0);
    expect(await all(app.db, "select seq from run_events where run_id=? and data like '%sample-owner%'", runId)).toHaveLength(0);
  } finally { await revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己登录了：读写命令都用他自己的登录在执行器沙箱里跑，结果记到他名下", async () => {
  await hold("reader", "self");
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
    const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%自己的示例账号运行%'", runId);
    expect(events).toHaveLength(3);
    expect(events.every(e => JSON.parse(e.data).holder === "reader")).toBe(true);
    expect(await all(app.db, "select actor from audit_events where action='credentials.command'")).toEqual(Array(3).fill({ actor: "reader" }));
    expect(verify).not.toHaveBeenCalled();
    // His login says he has no access: the outcome is his (recorded under him), the owner's login is not tried.
    writeFileSync(join(home, ".sample", "fixture-denied-url"), "");
    const denied = await gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    expect(denied.execution?.code).toBe(7);
    expect(denied.notice).toContain("没有这个资源的权限，可前往 " + url);
    expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
    expect(await knownAccess(app, kind, resource, "owner")).toBeUndefined();
  } finally { await revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("短期命令凭据只交给持有人的执行进程，未声明的变量会拒绝执行", async () => {
  drop();
  const supply = vi.fn<NonNullable<import("../../../../packages/plugin-sdk/credential.ts").CredentialCommand["memberCommandEnv"]>>()
    .mockResolvedValue({ FIXTURE_TOKEN: "fixture-reader-access" });
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login,
    provides: { commands: [{ name, loginEnv: ["FIXTURE_TOKEN"], memberCommandEnv: supply }] },
  }, () => ({}), app));
  await hold("reader", "self");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(["inspect"], {}, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString())).toMatchObject({ ownCommandLogin: true, otherEnv: false, token: false });
    expect(supply).toHaveBeenCalledWith(expect.objectContaining({ userId: "reader" }), ["inspect"]);
    expect(JSON.stringify(await all(app.db, "select detail from audit_events"))).not.toContain("fixture-reader-access");
    const { agentProfileSchema } = await import("../../../../src/core/config.ts");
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
    } finally { await revokeToolToken(scoped); }
    supply.mockResolvedValueOnce({ FIXTURE_TOKEN: "fixture-reader-access", FIXTURE_OTHER_TOKEN: "private" });
    expect(await gate(["inspect"], {}, borrowed)).toMatchObject({ decision: "deny" });
  } finally { await revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己没登录时：对话里的写命令替他发起登录，授权后这段对话接着做", async () => {
  setLogin(waitingLogin);
  const thread = await createThread(app, { userId: "reader", spaceId: "personal-reader", channel: "web" });
  const chat = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "示例", input: { conversationId: thread.id } })).id;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId: chat, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    expect(result).toMatchObject({ decision: "deny" });
    expect(result.message).toContain("授权完成后这段对话会自动接着做");
    expect(await credentialWaits(app, "reader", kind)).toMatchObject([{ conversationId: thread.id, runId: chat, requester: "reader" }]);
    expect(await credentialWaits(app, "owner", kind)).toEqual([]);
  } finally { await revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("成员借用本人 AI 登录、自己登录了：要审批的写命令批准后用他的登录执行", async () => {
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-reader");
  app.config.security.operationRules = [{ id: "edit", revision: 1, enabled: true, action: "approve", title: "改项目前问本人",
    match: { kind: "command", executable: name, subcommand: ["edit"] }, approval: { approver: "owner", waitSeconds: 30 } }];
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const pending = gate(["edit", "--project", "sample"], { stream: true }, borrowed);
    let ask: Awaited<ReturnType<typeof listAsks>>[number] | undefined;
    for (let i = 0; i < 200 && !ask; i++) {
      ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "command-gate");
      if (!ask) await new Promise(r => setTimeout(r, 50));
    }
    await answerAsk(app, ask!.id, { approved: true, by: "owner" });
    const result = await pending;
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString()).login).toBe("sample-reader");
  } finally { await revokeToolToken(borrowed); }
});

it("插件在调用时判定只读的命令（readOnlyCall）和声明的只读命令一样走兜底；判定按本人的上下文，判否或出错都不借", async () => {
  setLogin(waitingLogin);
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
  } finally { await revokeToolToken(borrowed); }
});

it("成员借用本人 HOME 的沙箱运行：兜底时由 omem 用本人的登录执行，不交给执行器拒掉", async () => {
  setLogin(waitingLogin);
  app.config.credentials.ownerFallback = true;
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    // The sandboxed wrapper asks for the executor stream: the read-only command runs here instead.
    const result = await gate(args, { stream: true }, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(result.notice).toContain("这次用");
    expect(result.permit).toBeUndefined();
    expect(await all(app.db, "select action from audit_events where action='credentials.command'")).toHaveLength(1);
    // A command no credential plugin declares, in the sandbox's executor: the refusal says only declared
    // commands switch to his own login, and how to get one for the rest.
    const { executionPermit } = await import("../../../../src/kernel/agent/commands/command-executor.ts");
    const boxed = { app, actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set<string>(),
      commandSandbox: { profile: {}, workspace: { ro: [], rw: [] } } } as unknown as Parameters<typeof executionPermit>[0];
    for (const fallback of [true, false]) {
      app.config.credentials.ownerFallback = fallback;
      await expect(() => executionPermit(boxed, borrowed, { command: "gh", args: ["pr", "list"], cwd: "" } as Parameters<typeof executionPermit>[2])).rejects.toThrow("凭据插件登记的命令会改用发起人自己的登录运行，gh 不是这类命令");
    }
  } finally { await revokeToolToken(borrowed); }
});

it("回答不是 omem 用户的同事：执行器只在本人批准过这一次后才用本人的登录运行插件命令", async () => {
  const { executionPermit } = await import("../../../../src/kernel/agent/commands/command-executor.ts");
  const guest = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: null, role: "assistant", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const boxed = { app, actor: "agent", userId: "owner", commandHomeUser: null, role: "assistant", runId, spaceId: "personal", spaces: [], tools: new Set<string>(),
      commandSandbox: { profile: {}, workspace: { ro: [], rw: [] } } } as unknown as Parameters<typeof executionPermit>[0];
    const call = { command: name, args, cwd: app.home } as Parameters<typeof executionPermit>[2];
    await expect(() => executionPermit(boxed, guest, call)).rejects.toThrow("这一轮在回答不是 omem 用户的同事");
    expect(await executionPermit(boxed, guest, call, true)).toEqual(expect.any(String));
    // Commands no credential plugin declares stay refused, approved or not.
    await expect(() => executionPermit(boxed, guest, { command: "gh", args: ["pr", "list"], cwd: "" } as Parameters<typeof executionPermit>[2], true)).rejects.toThrow("gh 不能用主人的登录运行");
  } finally { await revokeToolToken(guest); }
});

it("兜底时本人的登录也没有权限：把申请链接发给发起人，并说明要先登录自己的账号", async () => {
  setLogin(waitingLogin);
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-denied-url"), "");
  const borrowed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "owner", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  try {
    const result = await gate(args, { stream: true }, borrowed);
    expect(result.execution?.code, JSON.stringify(result)).toBe(7);
    expect(result.notice).toContain("也没有这个资源的权限");
    expect(result.notice).toContain("已把申请链接发给");
    const sent = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where title like '%要申请权限%'");
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain(url);
    expect(sent[0].body).toContain("先在 omem 授权");
    // The owner's login did not answer, so his own is asked for too.
    expect((await credentialHold(app, "reader", kind)).notified.invite).toBeTruthy();
  } finally { await revokeToolToken(borrowed); }
});

it.skipIf(!linuxSandbox)("兜底时先用成员自己的登录；他没权限就预检本人有权限再借用", async () => {
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
  expect(result.notice).toContain("没有这个资源的权限");
});

it.skipIf(!linuxSandbox)("插件没声明的拒绝（报错 JSON 的 message 写着 Permission Denied）也认成没权限：只读命令用本人的登录兜底", async () => {
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied-text"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
  expect(result.notice).toContain("没有这个资源的权限");
});

it.skipIf(!linuxSandbox)("插件的 outcome 认出纯文字的没权限：和声明认出的一样，成员的只读命令用本人的登录兜底，记下申请链接", async () => {
  drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: (ctx, show) => login(ctx, show), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: (call) => { const m = /没有项目 \S+ 的访问权限，申请：(\S+)/.exec(call.output); return m ? { reason: "denied", applyUrl: m[1] } : null; } }] },
  }, () => ({}), app));
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-denied-plain"), "");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  const result = await gate();
  expect(result.execution?.code, JSON.stringify(result)).toBe(0);
  expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect(await knownAccess(app, kind, resource, "reader")).toMatchObject({ allowed: 0, apply_url: "https://example.test/apply-plain" });
  expect(result.notice).toContain("没有这个资源的权限");
});

it("命令登录说明区分 AI 登录和命令登录，不预告借用成功、发链接或自动继续", async () => {
  const { commandLoginNote } = await import("../../../../src/kernel/agent/credentials/credential-execution.ts");
  expect(await commandLoginNote(app, "owner")).toBe("");
  const member = await commandLoginNote(app, "reader");
  expect(member).toContain(name);
  expect(member).toContain("用谁的登录由 omem 决定");
  expect(member).toContain("命令登录和本轮 AI 登录分开");
  expect(member).toContain("出借范围、隔离设置和权限核验");
  expect(member).toContain("写操作失败不要自行重试");
  expect(member).toContain("不打印令牌");
  app.config.credentials.ownerFallback = true;
  app.config.agents.accountIsolation = "require";
  expect(await commandLoginNote(app, "reader")).toBe(member);
  app.config.security.egress.mode = "all-sandboxed";
  expect(await commandLoginNote(app, "reader")).toBe(member);
  drop();
  await registerFixture(async () => ({ user: "sample" }));
  const owner = await commandLoginNote(app, "owner");
  expect(owner).toContain(name);
  expect(owner).toContain("只有 [omem] 明确说明");
  expect(owner).not.toContain("接入 AI 账号");
});

it("借用流程先执行调用者的插件判定，拒绝时不预检或借用", async () => {
  const remove = await registerCredential("guard", { id: "commands", name: "接口判定", login,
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
    const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" }))[0];
    await vi.waitFor(async () => expect((await pending())?.handler).toBe("credential-owner-write"));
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
  expect(await all(app.db, "select 1 from audit_events where action = 'credentials.owner-write'")).toHaveLength(1);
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

it.each([[0, "read"], [1, "write"], [2, null]] as const)("成员登录被拒后的性质卡选择 %i", async (choice, effect) => {
  drop();
  await registerFixture(undefined, () => ({ op: "sample.update", effect: "unknown", label: "查询项目详情" }));
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const write = ["edit", "--project", "sample", "--token", "test-secret"];
  const report = () => server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, code: 7, output: JSON.stringify({ code: "DENIED" }), cwd: app.home } });
  expect((await report()).json().notice).toContain("还未认定");
  const waiting = gate(write);
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).find(x => x.handler === "credential-owner-write");
  const card = await vi.waitFor(async () => {
    const ask = await pending();
    expect(ask).toBeDefined();
    return ask!;
  });
  expect(card.options.map(o => o.label)).toEqual(["只读，以后直接用我的登录", "是写操作，只这一次", "不行"]);
  expect(card.question).toContain("查询项目详情");
  expect(card.question).toContain("[REDACTED]");
  expect(card.question).not.toContain("test-secret");
  const answer = await answerAsk(app, card.id, { by: "owner", choice });
  const result = await waiting;
  if (effect) {
    expect(result.execution?.code).toBe(0);
    expect(Buffer.from(result.execution.stdout, "base64").toString()).toContain("sample-owner");
  } else expect(result).toMatchObject({ decision: "deny" });
  expect(await all(app.db, "select effect, ask_id, run_id from operation_facts where plugin=? and op=?", kind, "sample.update")).toEqual([
    { effect, ask_id: effect ? card.id : null, run_id: effect ? runId : null },
  ]);
  if (effect === "read") {
    verify.mockImplementation(async (_ctx, req) => ({ allowed: req.user === "owner", verifiedRead: req.user === "owner" && JSON.stringify(req.command?.args) === JSON.stringify(write) ? true : undefined }));
    expect(answer.result).toContain("操作键含有常见的写操作动词");
    const next = await gate(write);
    expect(next.execution?.code, JSON.stringify(next)).toBe(0);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), expect.objectContaining({ user: "owner" }));
    expect(await pending()).toBeUndefined();
    expect(await all(app.db, "select hits from operation_facts where plugin=? and op=?", kind, "sample.update")).toEqual([{ hits: 1 }]);
  }
  if (effect === "write") {
    await report();
    const next = gate(write);
    const known = await vi.waitFor(async () => {
      const ask = await pending();
      expect(ask).toBeDefined();
      return ask!;
    });
    expect(known.question).toContain("已认定为写操作");
    expect(known.options.map(o => o.label)).toEqual(["用我的账号执行这一次", "不行"]);
    await answerAsk(app, known.id, { by: "owner", choice: 1 });
    expect((await next).decision).toBe("deny");
  }
});

it("本人在命令审批卡上已经同意借出自己的登录：执行时不再发第二张借账号的卡", async () => {
  app.config.credentials.ownerFallback = true;
  mkdirSync(join(ownerHome, ".sample"), { recursive: true });
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const write = ["edit", "--project", "lend"];
  const ctx = { app, actor: "agent" as const, userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set<string>() };
  // Not refused yet: the gate's card says nothing about lending.
  expect(await ownerLendLine(app, ctx, name, write)).toBeNull();
  await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: write, code: 0, output: JSON.stringify({ code: "DENIED" }) } });
  // Refused on his own login: a card to the owner says approving lends the owner's login for this call.
  expect(await ownerLendLine(app, ctx, name, write)).toContain("批准就用你的");
  app.config.security.operationRules = [{ id: "writes", revision: 1, enabled: true, action: "approve",
    approval: { reuse: "window", waitSeconds: 3 }, match: { kind: "command", executable: name } }];
  const attempt = gate(write);
  const card = await vi.waitFor(async () => {
    const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "command-gate");
    expect(ask?.question).toContain("批准就用你的");
    return ask!;
  });
  // A channel may approve without an option index. A combined approval is still for one execution.
  await answerAsk(app, card.id, { by: "owner", approved: true });
  const ran = await attempt;
  expect(ran.execution?.code, JSON.stringify(ran)).toBe(0);
  expect(ran).not.toHaveProperty("ownerWrite");
  expect(Buffer.from(ran.execution.stdout, "base64").toString()).toContain("sample-owner");
  expect((await listAsks(app, { userId: "owner", status: "pending" })).filter((x) => x.handler === "credential-owner-write")).toHaveLength(0);
  const [saved] = await all<{context: string}>(app.db, "select context from asks where id=?", card.id);
  expect(JSON.parse(saved!.context)).toMatchObject({ used: 1, reuse: "once" });
  expect(await all(app.db, "select 1 from audit_events where action='credentials.owner-write'")).toHaveLength(1);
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
    const card = (await listAsks(app, { status: "pending" })).find((x) => x.id === held.askId)!;
    expect(card.question).toContain("批准就用你的");
    expect(card.options.map((o) => o.label)).toEqual(["只这一次"]);
    await answerAsk(app, card.id, { by: "owner", approved: true, choice: 0 });
    await vi.waitFor(async () => expect(await all(app.db, "select actor, action from audit_events where action = 'operation.approve'")).toHaveLength(1));
    // The owner approved, but no call for this working directory consumed that card.
    // Changing to an allow rule must not attach their login to the next invocation.
    app.config.security.operationRules = [];
    const attempt = gate(write);
    const separate = await vi.waitFor(async () => {
      const current = (await listAsks(app, { status: "pending" })).find(a => a.handler === "credential-owner-write");
      expect(current).toBeDefined();
      return current!;
    });
    await answerAsk(app, separate.id, { by: "owner", choice: 1 });
    expect((await attempt).decision).toBe("deny");
    expect(await all(app.db, "select 1 from audit_events where action='credentials.owner-write'")).toHaveLength(0);
  } finally { app.config.security.operationRules = []; }
});

it("交回 Agent 的输出是完整的：超过两万字节照样全给，超过上限时只留末尾并在 stderr 说明", async () => {
  setLogin(waitingLogin);
  app.config.credentials.ownerFallback = true;
  const result = await gate(["show", "--project", "sample", "--big", "300000"]);
  expect(result.execution?.code, JSON.stringify(result).slice(0, 500)).toBe(0);
  const stdout = Buffer.from(result.execution.stdout, "base64").toString();
  expect(stdout).toBe("a".repeat(300000) + "end");
  const { collect } = await import("../../../../src/kernel/agent/credentials/credential-execution.ts");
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
  await hold("reader", "self");
  const home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  writeFileSync(join(home, ".sample", "fixture-account"), "sample-reader");
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  const privateTmp = mkdtempSync(join(tmpdir(), "credential-tmp-"));
  mkdirSync(join(privateTmp, "w1"));
  writeFileSync(join(privateTmp, "w1", "seen"), "");
  const { agentProfileSchema } = await import("../../../../src/core/config.ts");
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
  } finally { await revokeToolToken(boxed); rmSync(privateTmp, { recursive: true, force: true }); }
});

it.skipIf(!linuxSandbox)("本人受管查询分别挂载目录与文件，缺失文件不新建、上级目录不开放", async () => {
  drop();
  const rel = ".tea-fixture", dir = join(ownerHome, rel);
  mkdirSync(dir);
  writeFileSync(join(dir, "credential.json"), "test-fixture");
  writeFileSync(join(dir, "unrelated"), "keep");
  setDrop(await registerCredential("fixture", { id: "account", name: "测试", login,
    provides: { commands: [{ name, state: [rel + "/state"], stateFiles: [rel + "/credential.json", rel + "/passport.json"],
      loginEnv: ["FIXTURE_TOKEN"], readOnly: [{ subcommand: ["show"] }], ownerCommandEnv: async () => ({ FIXTURE_TOKEN: "sample-login" }) },
      { name: "fixture-other", stateFiles: [rel + "/unrelated"] }] } }, () => ({}), app));
  Object.assign(app.config.agents.ownSandbox, { mode: "prefer", writable: [], hidden: [], includeKinds: ["archive"] });
  writeFileSync(join(app.home, "bin-fixtures", name), `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), dir = path.join(process.env.HOME, ".tea-fixture");
const existing = path.join(dir, "credential.json"), missing = path.join(dir, "passport.json");
const ok = fs.readFileSync(existing, "utf8") === "test-fixture" && process.env.FIXTURE_TOKEN === "sample-login";
fs.writeFileSync(existing, "updated"); fs.writeFileSync(path.join(dir, "state", "cursor"), "kept");
// A scratch parent can be writable INSIDE the sandbox; it must never write to the host.
let other = null;
try { other = fs.readFileSync(path.join(dir, "unrelated"), "utf8"); } catch {}
try { fs.writeFileSync(path.join(dir, "extra"), "sandbox-only"); } catch {}
console.log(JSON.stringify({ok, passportPresent:fs.existsSync(missing), otherHidden:other !== "keep"}));`, { mode: 0o755 });
  const id = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查询", input: {} })).id;
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId:id, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const result = await gate(args, {}, owner);
    expect(result.execution?.code, JSON.stringify(result)).toBe(0);
    expect(JSON.parse(Buffer.from(result.execution.stdout, "base64").toString())).toEqual({ok:true, passportPresent:false, otherHidden:true});
    expect(existsSync(join(dir, "extra"))).toBe(false);
    expect(readFileSync(join(dir, "credential.json"), "utf8")).toBe("updated");
    expect(readFileSync(join(dir, "state", "cursor"), "utf8")).toBe("kept");
    expect(existsSync(join(dir, "passport.json"))).toBe(false);
    expect(readFileSync(join(dir, "unrelated"), "utf8")).toBe("keep");
    writeFileSync(join(dir, "credential.json"), "test-fixture");
    writeFileSync(join(dir, "passport.json"), "fixture-passport");
    const both = await gate(args, {}, owner);
    expect(both.execution?.code, JSON.stringify(both)).toBe(0);
    expect(JSON.parse(Buffer.from(both.execution.stdout, "base64").toString())).toEqual({ok:true, passportPresent:true, otherHidden:true});
    rmSync(join(dir, "passport.json"));
    mkdirSync(join(dir, "passport.json")); // A wrong-type file is not promoted to a directory grant.
    const rejected = await gate(args, {}, owner);
    expect(rejected.execution).toBeUndefined();
    expect(rejected.decision).toBe("deny");
    expect(rejected.message).toMatch(/omem 未能准备所选账号的命令隔离环境/);
    const events = await all<{data:string}>(app.db, "select data from run_events where run_id=? and data like '%credential-command-setup%'", id);
    expect(events).toHaveLength(1);
    expect(events[0]!.data).not.toMatch(/passport|sample-login|test-fixture|\.tea-fixture/);
    rmSync(join(dir, "passport.json"), {recursive:true});
    symlinkSync(join(dir, "unrelated"), join(dir, "passport.json"));
    const link = await gate(args, {}, owner);
    expect(link.execution).toBeUndefined();
    expect(link.message).toBe(rejected.message);
    expect(readFileSync(join(dir, "unrelated"), "utf8")).toBe("keep");
  } finally { await revokeToolToken(owner); }
});


it.skipIf(!linuxSandbox)("成员登录有效而命令无法启动时，不换成主人的登录、不要求再授权", async () => {
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
  rmSync(join(app.home, "bin-fixtures", name), { force: true });
  const result = await gate();
  expect(result.decision).toBe("deny");
  expect(result.message).toContain("登录有效，但这条命令无法启动");
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect((await credentialHold(app, "reader", kind)).notified.invite).toBeUndefined();
});

it.skipIf(!linuxSandbox)("当天授权成功也保留自动邀请去重，过时的无登录结果不再发卡", async () => {
  const { requireCredential } = await import("../../../../src/kernel/agent/credentials/credential-registry.ts");
  const method = requireCredential(kind);
  let calls = 0;
  setLogin(async () => { calls++; return { user: "demo" }; });
  await inviteCredential(app, "reader", method, "none", { command: name, applyUrl: null });
  await vi.waitFor(async () => expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in"));
  const invited = (await credentialHold(app, "reader", kind)).notified.invite;
  expect(invited).toBeTruthy();
  await inviteCredential(app, "reader", method, "none", { command: name, applyUrl: null });
  expect(calls).toBe(1);
  expect((await credentialHold(app, "reader", kind)).notified.invite).toBe(invited);
  // Manual re-authorization remains possible; the automatic invitation is not reset.
  await startCredentialLogin(app, "reader", kind);
  expect(calls).toBe(2);
  expect((await credentialHold(app, "reader", kind)).notified.invite).toBe(invited);
});

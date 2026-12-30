import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { pendingConfirmation, name, kind, args, resource, app, server, token, runId, ownerHome, drop, linuxSandbox, check, verify, hold, gate, wrapper, setDrop, registerFixture, readOnlyCall } from "./execution-fixture.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { UNKNOWN_FALLBACK_LIMIT, approvedExecution, credentialExecution } from "../../../../src/kernel/agent/credentials/credential-execution.ts";
import { credentialCommand, credentialOutcome } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { knownAccess, recordAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialHold, registerCredential, setCredentialSharing } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { executedCommands } from "../../../../src/kernel/agent/commands/command-record.ts";
import { reportCommandTrouble } from "../../../../src/kernel/agent/commands/command-trouble.ts";
import { endActing, setActing } from "../../../../src/loops/rules/acting.ts";
import { createRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";

it("借用规则只限制换登录，拒绝不尝试兜底，审批只对这次有效，执行前重查设置", async () => {
  app.config.credentials.ownerFallback = true;
  const rule = { subject: "user:reader", target: "command:" + name, match: "keyword" as const, values: ["sample"], action: "deny" as "deny" | "approve" };
  app.config.plugins.loans = { fixture: { fallback: "allow", groups: [], rules: [rule] } };
  expect(await gate()).toMatchObject({ decision: "deny", message: expect.stringContaining("借用权限") });
  expect(verify).not.toHaveBeenCalled();
  rule.action = "approve";
  const first = gate();
  await answerAsk(app, (await pendingConfirmation())!.id, { approved: true, by: "owner" });
  expect((await first).execution?.code).toBe(0);
  const next = gate();
  const request = await pendingConfirmation();
  rule.action = "deny";
  await answerAsk(app, request!.id, { approved: true, by: "owner" });
  expect((await next).execution).toBeUndefined();
  app.config.credentials.ownerFallback = false;
  await run(app.db, "update credential_holds set state='logged-in' where user_id='reader' and kind=?", kind);
  expect(await gate()).toMatchObject({ decision: "allow", report: true });
});

const unknownText = "viewer account cannot inspect project 123";
const examples = () => all<{ kind: string; evidence: string }>(app.db, "select * from learned_command_troubles");
const fallbackAudits = () => all(app.db, "select * from audit_events where action='credentials.command' and json_extract(detail,'$.reason') like '%原因未识别%' ");
function ownerFailure(text: string) {
  mkdirSync(join(ownerHome, ".sample"), { recursive: true });
  writeFileSync(join(ownerHome, ".sample", "fixture-unknown"), text);
}
async function unknownOutcome(text = unknownText, argv = args, code = 9, auth = token) {
  return (await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + auth },
    payload: { command: name, args: argv, cwd: app.home, code, output: "member preview\n" + text + "\n", stdout: Buffer.from("member preview\n").toString("base64"),
      stderr: Buffer.from(text + "\n").toString("base64") } })).json();
}
async function readyUnknown() {
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  app.config.credentials.ownerFallback = true;
  await hold("reader", "self");
}

function pausePrecheck(allowed: boolean | null) {
  let resume!: () => void;
  const finish = new Promise<void>(resolve => { resume = resolve; });
  const checking = new Promise<void>(resolve => {
    verify.mockImplementationOnce(async () => { resolve(); await finish; return { allowed }; });
  });
  return { checking, resume };
}

// A prompt must follow the stopped precheck, and cannot be later than the next failure.
async function freshPrompt() {
  const previous = Date.now();
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(previous), { interval: 1 });
  await setRunOutput(app, runId, { accessRecheckAt: Date.now() });
}

it.skipIf(!linuxSandbox).each(["缺资源", "缺预检", "只读回调", "插件未定性但明确声明只读"])("识别出普通拒绝后仍保留成员原有的只读兜底（%s）", async mode => {
  await readyUnknown();
  const argv = mode === "缺资源" ? ["show"] : mode === "只读回调" ? ["inspect", "--project", "sample"] : args;
  if (mode === "缺预检") credentialCommand(name, argv)!.method.precheck = undefined;
  if (mode === "只读回调") readOnlyCall.mockReturnValue(true);
  if (mode === "插件未定性但明确声明只读") {
    drop();
    await registerFixture(undefined, () => ({ op: "sample.inspect", effect: "unknown" }));
  }
  const dir = join(accountHome(app, "reader"), ".sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-unknown"), "Error: Access denied");
  const out = await gate(argv);
  expect(out.execution.code).toBe(0);
  expect(executedCommands(runId, name, argv).map(c => [c.holder, c.reason])).toEqual([["owner", undefined], ["reader", "denied"]]);
  expect(out.notice).not.toContain("原因没认出来");
  expect(await examples()).toEqual([]);
  expect(verify).toHaveBeenCalledTimes(mode === "缺资源" || mode === "缺预检" ? 0 : 1);
});

it("静态只读遇到明确写入时不借本人登录，普通查询仍走原有兜底", async () => {
  app.config.credentials.ownerFallback = true;
  drop();
  await registerFixture(undefined, ({ argv }) => argv.includes("--apply")
    ? { op: "sample.apply", effect: "write" } : { op: "sample.show", effect: "unknown" });
  const write = [...args, "--apply"];
  const first = await gate(write);
  expect(first.execution).toBeUndefined();
  expect(first.retryRead).toBeFalsy();
  expect((await unknownOutcome(unknownText, write)).retryUnknown).toBeFalsy();
  const refused = await unknownOutcome("Error: HTTP 403 Forbidden", write);
  expect(refused).toMatchObject({ reason: "failed", notice: expect.stringContaining("无法确认这条命令只读") });
  expect(refused.retryDenied || refused.retryUnknown).toBeFalsy();
  expect(verify).not.toHaveBeenCalled();
  expect(executedCommands(runId, name, write).every(c => c.holder === "reader")).toBe(true);
  expect((await gate(args)).execution.code).toBe(0);
  expect(executedCommands(runId, name, args)[0]?.holder).toBe("owner");
});

it.skipIf(!linuxSandbox).each(["预检拒绝", "预检未知", "原始原因未知", "已执行成功", "已执行失败", "共享已收回", "刷新早于预检", "复查仍未通过"])(
  "只读回调遇到普通拒绝只有未启动且前台要求复查时可以重验（%s）", async mode => {
    await readyUnknown();
    readOnlyCall.mockReturnValue(true);
    const argv = ["inspect", "--project", "sample"];
    const dir = join(accountHome(app, "reader"), ".sample");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "fixture-unknown"), mode === "原始原因未知" ? unknownText : "Error: Access denied");
    if (mode === "已执行失败") ownerFailure(unknownText);
    if (mode === "刷新早于预检") await setRunOutput(app, runId, { accessRecheckAt: Date.now() });
    if (!mode.startsWith("已执行")) verify.mockResolvedValueOnce({ allowed: mode === "预检拒绝" ? false : null });
    expect((await gate(argv)).execution.code).toBe(mode === "已执行成功" ? 0 : 9);
    expect((await gate(argv)).execution.code).toBe(9);
    expect(verify).toHaveBeenCalledTimes(1);
    if (mode === "共享已收回") await setCredentialSharing(app, "owner", kind, { scope: "self" });
    if (mode !== "刷新早于预检") await freshPrompt();
    if (mode === "复查仍未通过") verify.mockResolvedValueOnce({ allowed: null });
    const allowed = mode === "预检拒绝" || mode === "预检未知";
    expect((await gate(argv)).execution.code).toBe(allowed ? 0 : 9);
    if (mode === "复查仍未通过") await freshPrompt();
    expect((await gate(argv)).execution.code).toBe(9);
    expect(verify.mock.calls.map(([, req]) => req.command?.args)).toEqual(mode === "预检拒绝" ? [argv, undefined, argv]
      : allowed || mode === "复查仍未通过" ? [argv, argv] : [argv]);
    const attempts = (await runEvents(app, runId)).filter(e => e.type === "status" && (e.data as { stage?: string }).stage === "credential-loan-result");
    expect(attempts).toHaveLength(allowed || mode.startsWith("已执行") ? 1 : 0);
  });

it("旧回调补报不能重复预检，取消、在途和已用的重查名额都不会因补充指示释放", async () => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const ctx = (await toolContextForToken(app, token))!;
  const argv = ["inspect", "--project", "sample"];
  const entry = credentialCommand(name, argv)!;
  const submit = (args = argv) => unknownOutcome("Error: Access denied", args);
  const ctrl = new AbortController();
  expect((await submit()).retryUnknown).toBe(true);
  const { checking, resume } = pausePrecheck(null);
  const attempt = credentialExecution(ctx, entry, argv, () => true, ctrl.signal, false, app.home, false, true);
  await checking;
  try {
    await freshPrompt();
    expect((await submit()).retryUnknown).toBeUndefined();
  } finally { ctrl.abort(); resume(); }
  await attempt;
  await freshPrompt();
  expect((await submit()).retryUnknown).toBeUndefined();
  for (let i = 1; i < UNKNOWN_FALLBACK_LIMIT; i++) {
    const other = ["inspect", "--project", "item-" + i];
    expect((await submit(other)).retryUnknown).toBe(true);
    verify.mockResolvedValueOnce({ allowed: null });
    expect((await gate(other, { retryUnknown: true })).execution.code).toBe(9);
  }
  await freshPrompt();
  expect((await submit(["inspect", "--project", "sixth"])).retryUnknown).toBeUndefined();
  expect(verify).toHaveBeenCalledTimes(UNKNOWN_FALLBACK_LIMIT);
  expect(executedCommands(runId, name).every(e => e.holder === "reader")).toBe(true);
});

it.each(["已拒绝", "未知", "复查仍拒绝", "复查抛错"])("垫片上报拒绝只在门禁内重查一次（%s）", async mode => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const argv = ["inspect", "--project", "sample"];
  const submit = () => unknownOutcome("Error: Access denied", argv);
  verify.mockResolvedValueOnce({ allowed: mode === "未知" ? null : false });
  expect((await submit()).retryUnknown).toBe(true);
  expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(9);
  expect((await submit()).retryUnknown).toBeUndefined();
  await freshPrompt();
  expect((await submit()).retryUnknown).toBe(true);
  expect(verify).toHaveBeenCalledOnce();
  if (mode === "复查仍拒绝") verify.mockResolvedValueOnce({ allowed: false });
  if (mode === "复查抛错") verify.mockRejectedValueOnce(new Error("cannot check"));
  const allowed = !mode.startsWith("复查");
  expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(allowed ? 0 : 9);
  await freshPrompt();
  expect((await submit()).retryUnknown).toBeUndefined();
  expect(verify.mock.calls.map(([, req]) => req.command?.args)).toEqual(mode === "未知" ? [argv, argv]
    : allowed ? [argv, undefined, argv] : [argv, undefined]);
});

it("同一资源同时复查只刷新一次拒绝，两个不同查询仍各核验完整命令", async () => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const first = ["inspect", "--project", "sample"], second = [...first, "--details"];
  const submit = (argv: string[]) => unknownOutcome("Error: Access denied", argv);
  verify.mockResolvedValueOnce({ allowed: null }).mockResolvedValueOnce({ allowed: false });
  for (const argv of [first, second]) {
    expect((await submit(argv)).retryUnknown).toBe(true);
    expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(9);
  }
  await freshPrompt();
  for (const argv of [first, second]) expect((await submit(argv)).retryUnknown).toBe(true);
  const ctx = (await toolContextForToken(app, token))!;
  const run = (argv: string[]) => credentialExecution(ctx, credentialCommand(name, argv)!, argv, () => true,
    new AbortController().signal, false, app.home, false, true);
  const { checking, resume } = pausePrecheck(true);
  const pending = Promise.all([run(first), run(second)]);
  await checking;
  resume();
  const results = await pending;
  expect(results.map(r => r && "execution" in r && r.execution?.code)).toEqual([0, 0]);
  expect(verify).toHaveBeenCalledTimes(5);
  expect(verify.mock.calls[2][1].command).toBeUndefined();
  expect(verify.mock.calls.slice(3).map(([, req]) => req.command?.args)).toEqual(expect.arrayContaining([first, second]));
});

it("垫片只让原来的成员只读兜底重查非零拒绝，仍核验实际调用、授权和次数", async () => {
  await readyUnknown();
  const legacy = ["inspect", "--project", "sample"], denied = "Error: HTTP 403 Forbidden";
  expect((await unknownOutcome(denied, legacy)).retryUnknown).toBeUndefined();
  readOnlyCall.mockReturnValue(true);
  expect((await unknownOutcome(denied, legacy, 0)).retryUnknown).toBeUndefined();
  const hit = await unknownOutcome(denied, legacy);
  expect(hit.retryUnknown).toBe(true);
  expect(hit.unrecognized || hit.retryDenied || hit.executionId).toBeFalsy();
  verify.mockResolvedValue({ allowed: true });
  const noProof = await gate(legacy, { retryUnknown: true });
  expect(noProof.execution.code).toBe(9);
  expect(noProof.notice).toContain("未核实");
  expect((await unknownOutcome(denied, legacy)).retryUnknown).toBeUndefined();
  expect(await fallbackAudits()).toEqual([]);
  const noTarget = ["show"];
  expect((await unknownOutcome(denied, noTarget)).retryUnknown).toBe(true);
  await setCredentialSharing(app, "owner", kind, { scope: "self" });
  expect((await gate(noTarget, { retryUnknown: true })).execution.code).toBe(9);
  expect((await unknownOutcome(denied, noTarget)).retryUnknown).toBeUndefined();
  expect(executedCommands(runId, name).every(c => c.holder === "reader")).toBe(true);
});

it("两路都报拒绝但没换行时，旧只读回调仍可在核验后重查", async () => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const argv = ["inspect", "--project", "sample"];
  const stdout = '{"error":{"message":"permission denied"}}', stderr = "Error: Access denied\n";
  const result = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: argv, cwd: app.home, code: 1, output: stdout + stderr,
      stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(stderr).toString("base64") } });
  expect(result.json().retryUnknown).toBe(true);
  expect(verify).not.toHaveBeenCalled();
  expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(0);
  expect(verify).toHaveBeenCalledOnce();
  expect(executedCommands(runId, name, argv).map(c => [c.holder, c.reason])).toEqual([["owner", undefined], ["reader", "denied"]]);
});

it.each(["仅有提示", "已知无权", "核验通过", "预检中撤销共享"])("只有只读回调时，报告同一次失败也要核实共享本人的本次读取权（%s）", async mode => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const argv = ["inspect", "--project", "sample"];
  verify.mockResolvedValueOnce({ allowed: mode !== "已知无权" });
  expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
  expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(9);
  verify.mockImplementationOnce(async () => {
    if (mode === "预检中撤销共享") await setCredentialSharing(app, "owner", kind, { scope: "self" });
    return mode === "仅有提示" ? { allowed: true } : { allowed: true, verifiedRead: true };
  });
  const ctx = (await toolContextForToken(app, token))!;
  const text = await reportCommandTrouble(ctx, { command: name, args: argv, kind: "denied", why: unknownText });
  expect(text).toContain("已按没有权限处理");
  expect(verify).toHaveBeenCalledTimes(mode === "已知无权" ? 1 : 2);
  for (const [checker, request] of verify.mock.calls) {
    expect(checker.userId).toBe("owner");
    expect(request).toEqual({ user: "owner", resource, command: { name, args: argv } });
  }
  const ran = mode === "核验通过";
  expect(text.includes("重查的结果")).toBe(ran);
  expect(executedCommands(runId, name, argv).map(c => c.holder)).toEqual(ran ? ["owner", "reader"] : ["reader"]);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
});

it.skipIf(!linuxSandbox).each(["show", "inspect"])("没有预检的 %s 遇到明确拒绝时不尝试已知无权的本人，其他资源仍可兜底", async verb => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(verb === "inspect");
  const argv = [verb, "--project", "sample"];
  credentialCommand(name, argv)!.method.precheck = undefined;
  const dir = join(accountHome(app, "reader"), ".sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-denied"), "");
  await recordAccess(app, kind, resource, "owner", false, "test");
  expect((await gate(argv)).execution.code).toBe(7);
  expect(executedCommands(runId, name, argv).map(c => c.holder)).toEqual(["reader"]);
  expect((await gate([verb, "--project", "other"])).execution.code).toBe(0);
  expect(verify).not.toHaveBeenCalled();
});

it.skipIf(!linuxSandbox)("只有只读回调时，插件直接认出的拒绝也要核验本人的读取权", async () => {
  await readyUnknown();
  readOnlyCall.mockReturnValue(true);
  const argv = ["inspect", "--project", "sample"];
  const dir = join(accountHome(app, "reader"), ".sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-denied"), "");
  verify.mockResolvedValueOnce({ allowed: true });
  const denied = await gate(argv);
  expect(denied.execution.code).toBe(7);
  expect(denied.notice).toContain("未核实");
  expect((await gate(argv)).execution.code).toBe(0);
  expect(verify).toHaveBeenCalledTimes(2);
  expect(executedCommands(runId, name, argv).map(c => c.holder)).toEqual(["owner", "reader", "reader"]);
});

it.skipIf(!linuxSandbox)("直接执行的认不出失败：本人成功后交回本人结果并学到；下次已认出，只执行本人那一次", async () => {
  await readyUnknown();
  drop();
  const directories: string[] = [];
  await registerFixture(undefined, call => { directories.push(call.cwd); return null; });
  const dir = join(accountHome(app, "reader"), ".sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-unknown"), unknownText);
  const first = await gate();
  expect(first.execution.code).toBe(0);
  expect(directories.length).toBeGreaterThanOrEqual(3);
  expect([...new Set(directories)]).toEqual([app.home]);
  expect(executedCommands(runId, name, args).map(e => [e.holder, e.cwd])).toEqual([["owner", app.home], ["reader", app.home]]);
  expect(JSON.parse(Buffer.from(first.execution.stdout, "base64").toString()).cwd).not.toBe(app.home);
  expect(first.notice).toContain("原因没认出来");
  expect(verify).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner" }), { command: { name, args }, resource, user: "owner" });
  expect(await examples()).toMatchObject([{ kind: "denied", evidence: "本人的登录原样重跑成功" }]);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(0);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(1);
  const statuses = () => all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%发起人自己的登录%'", runId);
  expect(await statuses()).toHaveLength(1);
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  expect((await gate()).execution.code).toBe(0);
  expect(await statuses()).toHaveLength(1);
});

it("垫片结果上报：认不出的失败回闸门用本人成功的结果取证，不再执行成员的命令", async () => {
  await readyUnknown();
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(0);
  expect(out.notice).toContain("原因没认出来");
  expect(out.notice).toContain("主人");
  expect(await examples()).toMatchObject([{ kind: "denied", evidence: "本人的登录原样重跑成功" }]);
  expect(await all(app.db, "select * from command_trouble_reports")).toHaveLength(0);
  expect(await fallbackAudits()).toHaveLength(1);
  // The member's own failure stays on the run event, so a failure nobody recognized can still be read later.
  const retried = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%原因未识别%'", runId);
  expect(JSON.parse(retried[0].data).failed).toContain(unknownText.trim().slice(-40));
  expect(JSON.parse((await fallbackAudits())[0].detail as string).failed).toBeUndefined();
  const next = await unknownOutcome();
  expect(next.reason).toBe("denied");
  expect(next.retryUnknown).toBeUndefined();
  expect(next.retryDenied).toBe(true);
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  expect((await gate(args, { retryDenied: true })).execution.code).toBe(0);
  expect(await fallbackAudits()).toHaveLength(1);
});

it.each([unknownText.replace("123", "987"), "the backend is temporarily unavailable"])("本人也失败：保留成员的原始输出，只有不同失败才补说明（%s）", async text => {
  await readyUnknown(); ownerFailure(text);
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const original = executedCommands(runId, name, args)[0];
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution).toEqual({ code: 9, stdout: Buffer.from("member preview\n").toString("base64"), stderr: Buffer.from(unknownText + "\n").toString("base64") });
  expect(!!out.notice).toBe(text !== unknownText.replace("123", "987"));
  if (out.notice) expect(out.notice).toContain("也没查到");
  expect(executedCommands(runId, name, args)).toEqual([original]);
  expect(executedCommands(runId, name, args)[0]).toBe(original);
  expect(await examples()).toHaveLength(0);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
});

it("连接、解析和临时服务错误不借用本人登录，不学习权限拒绝", async () => {
  await readyUnknown();
  for (const text of ["Error: connect ETIMEDOUT example.test:443", "Error: getaddrinfo ENOTFOUND example.test",
    "Error: socket hang up", "请求超时", "the backend is temporarily unavailable",
    '{"ok":false,"error":{"code":"ECONNRESET"}}', 'Error: HTTP 403: {"error":{"code":429}}',
    'Error: HTTP 403: {"error":{"code":"TOKEN_EXPIRED"}}']) {
    const result = await unknownOutcome(text);
    expect(result.reason, text).toBe("failed");
    expect(result.retryUnknown, text).toBeUndefined();
    expect(result.retryDenied, text).toBeUndefined();
  }
  for (const [stdout, stderr] of [
    ['{"rows":[]}\n', "Error: socket hang up\n"], ['{"rows":[]}\n', "retrying\nHTTP 401\n"],
    ['{"rows":[]}\n', "HTTP 503\n"], ['{"rows":[]}\n', "EACCES: permission denied, open '/tmp/a'\n"],
    ['{"partial":', "HTTP 401\n"], ['{"ok":false,"error":"Permission denied"}', "HTTP 503\n"],
  ] as const) {
    const mixed = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
      payload: { command: name, args, cwd: app.home, code: 1, output: stdout + stderr,
        stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(stderr).toString("base64") } });
    expect(mixed.json().retryUnknown || mixed.json().retryDenied, stderr).toBeFalsy();
    expect(mixed.json().unrecognized, stderr).toBeUndefined();
    expect(executedCommands(runId, name, args)[0]?.loginBlocked, stderr).toBe(true);
  }
  expect(verify).not.toHaveBeenCalled();
  expect(await fallbackAudits()).toEqual([]);
  expect(await examples()).toEqual([]);
  expect(await knownAccess(app, kind, resource, "reader")).toBeUndefined();
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
});

it.each(["报错太短", "检查时原账号已成功"])("借本人登录成功也不能按失效证据写入无权：%s", async why => {
  await readyUnknown();
  const succeeded = why === "检查时原账号已成功";
  if (succeeded) check.mockImplementationOnce(async () => {
    await unknownOutcome("ok", args, 0);
    return { state: "ok" };
  });
  expect(await unknownOutcome(succeeded ? unknownText : "Error: 123")).toMatchObject({ retryUnknown: true });
  const result = await gate(args, { retryUnknown: true });
  expect(result.execution?.code).toBe(0);
  expect(check).toHaveBeenCalledOnce();
  expect(await examples()).toEqual([]);
  expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(succeeded ? 1 : undefined);
  expect((await knownAccess(app, kind, resource, "owner"))?.allowed).toBe(1);
});

it("原命令已经成功，等待中的旧失败不得再占用兜底登录", async () => {
  await readyUnknown();
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const prior = executedCommands(runId, name, args)[0];
  verify.mockImplementationOnce(async () => {
    await unknownOutcome("ok", args, 0);
    return { allowed: true, verifiedRead: true };
  });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(verify).toHaveBeenCalledOnce();
  expect(await fallbackAudits()).toEqual([]);
  expect(executedCommands(runId, name, args)).toMatchObject([{ holder: "reader", code: 0 }, prior]);
  expect((await gate(args, { retryUnknown: true })).decision).toBe("deny");
});

it("垫片重查不能换工作目录，已报告的失败不能再兜底", async () => {
  await readyUnknown();
  for (const change of ["cwd", "reported"] as const) {
    expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
    if (change === "reported") executedCommands(runId, name, args)[0]!.reported = true;
    const out = await gate(args, { retryUnknown: true, cwd: change === "cwd" ? ownerHome : app.home });
    expect(out.execution.code).toBe(9);
  }
  expect(verify).not.toHaveBeenCalled();
  expect(await fallbackAudits()).toEqual([]);
});

it.each(["unknown option --bad", "unknown command inspect", "unknown flag --bad", "usage: acme show", "missing required parameter", "required option --id", "invalid argument project", "未知命令", "未知选项", "缺少参数"])("用法错误直接交回，不重跑：%s", async text => {
  await readyUnknown();
  expect((await unknownOutcome(text)).retryUnknown).toBeUndefined();
  expect(await fallbackAudits()).toHaveLength(0);
});

it("同一组参数只试一次，每次运行至多试五条不同命令；失败不标过期", async () => {
  await readyUnknown(); ownerFailure(unknownText);
  for (let i = 0; i < UNKNOWN_FALLBACK_LIMIT; i++) {
    const argv = ["show", "--project", "sample-" + i];
    expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
    expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(9);
    expect((await unknownOutcome(unknownText, argv)).retryUnknown).toBeUndefined();
  }
  expect((await unknownOutcome(unknownText, ["show", "--project", "sixth"])).retryUnknown).toBeUndefined();
  expect(await fallbackAudits()).toHaveLength(UNKNOWN_FALLBACK_LIMIT);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
  expect(await examples()).toHaveLength(0);
});

it("写操作、退出码零、act_as 和访客不做未知失败重查", async () => {
  await readyUnknown();
  expect((await unknownOutcome(unknownText, ["edit", "--project", "sample"])).retryUnknown).toBeUndefined();
  expect((await unknownOutcome(unknownText, args, 0)).retryUnknown).toBeUndefined();
  await expect(() => setActing(app, runId, "reader")).rejects.toThrow("只有本人");
  const rule = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "代成员查询" });
  const auth = issueToolToken({ userId: "owner", runId: rule.id, commandHomeUser: "reader", actor: "agent",
    spaceId: "personal-reader", spaces: ["personal-reader"], tools: new Set() });
  await setActing(app, rule.id, "reader", true);
  try {
    const outcome = await unknownOutcome(unknownText, args, 9, auth);
    expect(outcome.unrecognized).toBe(true);
    expect(outcome.retryUnknown).toBeUndefined();
    expect(executedCommands(rule.id).at(-1)?.holder).toBe("reader");
  } finally { endActing(rule.id); await revokeToolToken(auth); }
  await run(app.db, "update runs set kind='guest' where id=?", runId);
  expect((await unknownOutcome()).retryUnknown).toBeUndefined();
  expect(await fallbackAudits()).toHaveLength(0);
});

it.each(["failed", "ok"] as const)("插件明确说 %s 时尊重插件，不重跑", async reason => {
  await readyUnknown(); drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: () => ({ reason }) }] } }, () => ({}), app));
  expect((await unknownOutcome()).retryUnknown).toBeUndefined();
  expect(await fallbackAudits()).toHaveLength(0);
});

it.each(["expired", "missing"] as const)("本人成功、检查成员登录是 %s：学到登录失效，不提醒他", async state => {
  await readyUnknown();
  check.mockResolvedValue({ state });
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(0);
  expect(await examples()).toMatchObject([{ kind: state === "missing" ? "unauthenticated" : "expired" }]);
  expect((await credentialHold(app, "reader", kind)).state).toBe("expired");
  expect(await all(app.db, "select id from notifications where user_id='reader'")).toHaveLength(0);
});

it("登录检查失败只交回本人成功的结果，不学、不标过期", async () => {
  await readyUnknown(); check.mockRejectedValue(new Error("unavailable"));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(await examples()).toHaveLength(0);
  expect((await credentialHold(app, "reader", kind)).state).toBe("logged-in");
});

it("本人登录中途不可用时保留成员结果", async () => {
  await readyUnknown();
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  await setCredentialSharing(app, "owner", kind, { scope: "self", members: [] });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(out.notice).toBeUndefined();
  expect(await examples()).toHaveLength(0);
});

it.each(["继续共享", "收回共享", "持有人禁止命令"])("借用状态写入后、程序启动前再次检查授权（%s）", async mode => {
  await readyUnknown();
  const marker = join(ownerHome, "started"), argv = [...args, "--write", marker];
  expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
  const emit = app.emit.bind(app);
  let attempts = 0;
  const delivery = vi.spyOn(app, "emit").mockImplementation(async event => {
    await emit(event);
    if (event.type !== "run-event" || event.runId !== runId || event.event.type !== "status") return;
    const data = event.event.data as { holder?: string; command?: string };
    if (data.holder !== "owner" || data.command !== name) return;
    attempts++;
    if (mode === "收回共享") await setCredentialSharing(app, "owner", kind, { scope: "self" });
    if (mode === "持有人禁止命令") app.config.security.operationRules.push({
      id: "deny-holder", enabled: true, revision: 1, action: "deny", scope: { members: ["owner"] }, match: { kind: "command", executable: name },
    });
  });
  try {
    const result = await gate(argv, { retryUnknown: true });
    const launched = mode === "继续共享";
    expect(attempts).toBe(1);
    expect(existsSync(marker)).toBe(launched);
    expect(result.execution.code).toBe(launched ? 0 : 9);
    expect(executedCommands(runId, name, argv).map(c => c.holder)).toEqual(launched ? ["owner", "reader"] : ["reader"]);
    const results = (await runEvents(app, runId)).filter(e => e.type === "status" && (e.data as { stage?: string }).stage === "credential-loan-result");
    expect(results).toHaveLength(launched ? 1 : 0);
  } finally { delivery.mockRestore(); }
});

it("真实垫片将认不出的失败换成本人的成功输出，不先泄出成员的预览", async () => {
  await hold("reader", "self"); drop();
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  // Switch on fallback only after the wrapper's own command finished, exercising its outcome/reentry path.
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: call => { if (call.holder === "reader") app.config.credentials.ownerFallback = true; return null; } }] } }, () => ({}), app));
  const out = await wrapper(token, "unknown");
  expect(out.code).toBe(0);
  expect(out.stdout).not.toContain("member preview");
  expect(out.stderr.toString()).toContain("原因没认出来");
  expect(await examples()).toHaveLength(1);
});


it("本人重跑被中止时保留成员的输出与退出码", async () => {
  await readyUnknown();
  const argv = [...args, "--hang"];
  expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const out = await credentialExecution((await toolContextForToken(app, token))!, credentialCommand(name, argv)!, argv,
      () => true, controller.signal, false, app.home, false, true);
    expect(out && "execution" in out && out.execution?.code).toBe(9);
    expect(out && "notice" in out && out.notice).toBeFalsy();
    expect(await examples()).toHaveLength(0);
  } finally { clearTimeout(timer); }
});

it("未提供登录检查时仍交回本人成功结果，不学", async () => {
  await readyUnknown(); drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }] }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(await examples()).toHaveLength(0);
});

it("本人退出码零但插件认成拒绝时保留成员失败，不学", async () => {
  await readyUnknown(); drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: c => c.holder === "owner" ? { reason: "denied" } : null }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(out.notice).toContain("也没查到");
  const receipts = await all<{data: string}>(app.db, "select data from run_events where run_id=? and data like '%credential-loan-result%'", runId);
  expect(receipts.map(e => JSON.parse(e.data).loan)).toMatchObject([{ route: "unknown", result: "denied", code: 0 }]);
  expect(await examples()).toHaveLength(0);
});

it("未知失败重查和批准执行都尊重插件判定的成功，并保留非零退出码", async () => {
  await readyUnknown(); drop();
  ownerFailure("partial result available");
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, state: [".sample"], readOnly: [{ subcommand: ["show"] }],
      outcome: call => call.holder === "owner" ? { reason: "ok" } : null }] } }, () => ({}), app));
  expect(await unknownOutcome(unknownText, args, 7)).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(Buffer.from(out.execution.stderr, "base64").toString()).toContain("partial result available");
  const history = executedCommands(runId, name, args);
  expect(history).toMatchObject([{ holder: "owner", code: 9 }, { holder: "reader", code: 7 }]);
  expect(history[0]!.reason).toBeUndefined();
  const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%credential-loan-result%'", runId);
  expect(events.map(e => JSON.parse(e.data).loan)).toMatchObject([{ route: "unknown", result: "ok", code: 9 }]);
  const approved = await approvedExecution((await toolContextForToken(app, token))!, credentialCommand(name, args)!, args, "owner",
    () => true, new AbortController().signal, app.home, { approvedBy: "owner" });
  expect(approved.execution?.code).toBe(9);
  expect(approved.failure).toBeUndefined();
});

it.skipIf(!linuxSandbox)("本人首次共享重查把插件确认的非零成功原样交回终端", async () => {
  await hold("reader", "all"); drop();
  const home = join(accountHome(app, "reader"), ".sample");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "fixture-unknown"), "partial result available");
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), precheck: verify,
    provides: { commands: [{ name, state: [".sample"], readOnly: [{ subcommand: ["show"] }], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: call => call.holder === "owner" ? { reason: "denied" } : { reason: "ok" } }] } }, () => ({}), app));
  const owner = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: [], tools: new Set() });
  try {
    const result = await wrapper(owner, "stdout");
    expect(result.code, result.stderr.toString()).toBe(9);
    expect(result.stdout.trim()).toBe("member preview");
    expect(result.stderr.toString()).toContain("partial result available");
    expect((await knownAccess(app, kind, resource, "reader"))?.allowed).toBe(1);
    const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%credential-loan-result%'", runId);
    expect(events.map(e => JSON.parse(e.data).loan)).toMatchObject([{ result: "ok", code: 9, route: "resource", holder: "reader" }]);
  } finally { await revokeToolToken(owner); }
});

it("重查期间停用插件，退出码零和缺少登记都不能当成借用成功", async () => {
  await readyUnknown(); drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: call => {
      if (call.holder !== "owner") return null;
      drop();
      return { reason: "ok" };
    } }] } }, () => ({}), app));
  const entry = credentialCommand(name, args)!;
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  const call = { command: name, args, code: 0, output: "ok" };
  expect(await credentialOutcome(app, "owner", runId, call)).toEqual({});
  expect(await credentialOutcome(app, "owner", runId, { ...call, expectedMethod: entry.method })).toEqual({ reason: "failed" });
  expect(executedCommands(runId, name, args)).toMatchObject([{ holder: "reader", code: 9 }]);
  const events = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%credential-loan-result%'", runId);
  expect(events.map(e => JSON.parse(e.data).loan)).toMatchObject([{ route: "unknown", result: "failed", code: 0 }]);
  expect(await examples()).toEqual([]);
});

it("兜底结果判定期间发起人已成功，迟到的失败不覆盖新结果", async () => {
  await readyUnknown(); drop();
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: async call => {
      if (call.holder !== "owner") return null;
      await unknownOutcome("ok", args, 0);
      return { reason: "denied" };
    } }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const original = executedCommands(runId, name, args)[0];
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(executedCommands(runId, name, args)).toMatchObject([{ holder: "reader", code: 0 }, original]);
  expect(await fallbackAudits()).toHaveLength(1);
  expect(await examples()).toEqual([]);
});

it.skipIf(!linuxSandbox).each([undefined, unknownText, "backend service unavailable"])("执行器垫片上报未知失败，宿主成功替换或保留原始失败（%s）", async ownerProblem => {
  await hold("reader", "self"); drop();
  verify.mockResolvedValue({ allowed: true, verifiedRead: true });
  const state = join(accountHome(app, "reader"), ".sample");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "fixture-unknown"), unknownText);
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: call => { if (call.holder === "reader") app.config.credentials.ownerFallback = true; return null; } }] } }, () => ({}), app));
  const { agentProfileSchema } = await import("../../../../src/core/config.ts");
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const boxed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(),
    commandSandbox: { profile, workspace: { ro: [], rw: [] } } });
  commandGateDir(app, true);
  if (ownerProblem) ownerFailure(ownerProblem);
  try {
    const out = await wrapper(boxed, "", true);
    if (ownerProblem) {
      expect(out.code, out.stderr.toString()).toBe(9);
      expect(out.stdout).toBe("member preview\n");
      expect(out.stderr.toString()).toContain(unknownText);
      expect(out.stderr.toString()).not.toContain("原因没认出来");
      expect(out.stderr.toString().includes("也没查到")).toBe(ownerProblem !== unknownText);
      expect(await examples()).toHaveLength(0);
    } else {
      expect(out.code, out.stderr.toString()).toBe(0);
      expect(out.stdout).not.toContain("member preview");
      expect(out.stderr.toString()).toContain("原因没认出来");
      expect(await examples()).toHaveLength(1);
    }
  } finally { await revokeToolToken(boxed); }
});


it("检查确认短令牌过期时也学到 expired，先自动续签，不先催成员重新登录", async () => {
  await readyUnknown(); drop();
  check.mockResolvedValue({ state: "expired" });
  setDrop(await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    refresh: async () => ({ expiresAt: Date.now() + 60_000 }),
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }] }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(await examples()).toMatchObject([{ kind: "expired" }]);
  expect((await credentialHold(app, "reader", kind)).error).toContain("正在重试续签");
  expect(await all(app.db, "select * from notifications where user_id='reader'")).toHaveLength(0);
});

it.each([{ allowed: true }, { allowed: false }, { allowed: null }])("有资源的未知失败重查也要预检并确认本次读取 %j", async proof => {
  await readyUnknown();
  verify.mockResolvedValue(proof);
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(out.notice).toContain("未核实");
  expect(await examples()).toHaveLength(0);
  expect(await fallbackAudits()).toHaveLength(0);
  expect(await knownAccess(app, kind, resource, "reader")).toBeUndefined();
});

it("缺少本机依赖时不尝试本人的账号，也不把查询结果里的报错当成本地失败", async () => {
  await readyUnknown();
  for (const msg of ["sh: helper: command not found", "Cannot find module 'sample'", "spawn helper ENOENT",
    JSON.stringify({ status: "error", error: { code: "HELPER_INSTALL_PATH_ERROR", message: "helper installed but not found in PATH" } })]) {
    expect(await unknownOutcome(msg)).toMatchObject({ reason: "failed" });
    expect(executedCommands(runId, name, args)[0]?.loginBlocked).toBe(true);
  }
  expect(await unknownOutcome("sh: helper: command not found", args, 0)).toEqual({});
  expect(verify).not.toHaveBeenCalled();
});

import { mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { contextOf } from "../../../../src/kernel/agent/command-gate/requests.ts";
import { matchesGuestArgs } from "../../../../src/kernel/agent/prompt/guest-policy.ts";
import { commandGate, decideCommandCard } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { digest } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { guestCredential } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { credentialHold, setCredentialSharing } from "../../../../src/kernel/agent/credentials/credentials.ts";
import * as processes from "../../../../src/kernel/agent/host/spawn.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { createRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { testApp, testLarkConfig, until } from "../../../helpers.ts";

const guestSpec = "help-desk", command = "acct", chatId = "oc_duty", senderId = "ou_guest", userId = "owner";
const sample = "sample-parameter-42";
const read = ["user", "get", sample], unknown = ["user", "verify", sample], write = ["user", "edit", sample];
const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>();
const tools = ["run_protected_command", "request_command_approval"];
let app: Awaited<ReturnType<typeof testApp>>, drop: () => void, threadId: string, destinations: string[];

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "project-a", name: "项目 A" });
  threadId = (await createThread(app, { spaceId: "project-a", channel: "lark", key: `guest:${guestSpec}:${chatId}`, userId })).id;
  Object.assign(testLarkConfig(app), { enabled: true, ownerOpenId: "ou_owner" });
  destinations = [];
  setLarkClient({ im: {
    chatMembers: { get: async () => ({ code: 0, data: { items: ["ou_owner", "ou_wang", "ou_lin", senderId].map(member_id => ({ member_id })), has_more: false } }) },
    message: {
      create: async ({ data }: { data: { receive_id: string } }) => {
        destinations.push(data.receive_id);
        return { code: 0, data: { message_id: "om_card" + destinations.length } };
      },
      patch: async () => ({ code: 0 }),
    },
  } } as never);
  judge.mockReset().mockReturnValue(null);
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [
      { name: command, judge, readOnly: [{ subcommand: ["user", "get"] }, { subcommand: ["group", "get"] }],
        describe: ({ argv }) => ({ op: "user." + argv[1], effect: argv[1] === "edit" ? "write" : argv[1] === "list" ? "read" : "unknown",
          ...(argv.includes("--private") && { lendable: false }) }) },
      { name: "other-cli", readOnly: [{ subcommand: ["user", "get"] }] },
    ] } });
});
afterEach(() => { setLarkClient(null); drop(); app.db.close(); });

function profile(approver?: "owner" | "members") {
  const allow = ["get", "list", "verify", "edit"].map(verb => ({ command, subcommands: ["user " + verb] }));
  saveAgentSpec(app, { name: guestSpec, description: "答疑", prompt: "查询项目资料。", tools, guest: { allow, approver } }, "user");
}
async function turn() {
  const input = { guestSpec, senderId, senderName: "小陈", chatId, threadId, bot: "main" };
  const runId = (await createRun(app, { userId, kind: "guest", title: "访客提问", spaceId: "project-a", input })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  return { app, actor: "agent" as const, runId, userId, role: "guest", spec: guestSpec, spaceId: "project-a", spaces: ["project-a"],
    writable: [], commandHomeUser: null, commandTurn: "turn", tools: new Set(tools), larkChats: [] };
}
async function member(id: string, name: string, loggedIn: boolean) {
  await createUser(app, { id, name });
  await linkIdentity(app, id, "lark", "ou_" + id);
  if (loggedIn) {
    mkdirSync(accountHome(app, id), { recursive: true });
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", id, "fixture:account", JSON.stringify({ scope: "self" }));
  }
}
const gate = (ctx: Awaited<ReturnType<typeof turn>>, args: string[], name = command) =>
  commandGate(app, ctx, { command: name, args, cwd: app.home, credentialExecution: true });
const audits = async () => (await auditLog(app)).filter(row => row.action === "credentials.command");
const asks = async (status?: "pending") => (await listAsks(app, { status })).filter(a => a.handler === "command-gate");
const pending = () => asks("pending");
/** The one waiting for an answer, once it has been sent: it is stored first. */
async function card() {
  await vi.waitFor(async () => { expect(await pending()).toHaveLength(1); expect(destinations.length).toBeGreaterThanOrEqual((await asks()).length); }, { timeout: 5000 });
  return (await pending())[0]!;
}
const rule = { id: "guest-rule", enabled: true, revision: 1, scope: { guest: true }, match: { kind: "command", executable: command } } as const;

it("只跳过 lead 声明的参数，开关后的第一个词就是子命令", () => {
  const allow = { subcommands: ["user get", "log"], lead: ["--site=", "--json"] };
  for (const args of [read, ["--site", "cn", "--json", ...read], ["--site=cn", ...read], ["--json", ...read, "--more"], ["--json", "log", "search", "x"]])
    expect(matchesGuestArgs(args, allow), args.join(" ")).toBe(true);
  for (const args of [["--x", "danger", ...read], ["--json", "danger", ...read], ["--json=cn", ...read],
    ["--site"], ["--site", ...read], ["--site=", ...read], ["--site", "--x", ...read], ["--site=cn", "user", "get-all"], ["user", "list"], ["logs"], []])
    expect(matchesGuestArgs(args, allow), args.join(" ")).toBe(false);
  expect(matchesGuestArgs(["--site", "cn", "--json", ...read], { ...allow, lead: ["--site="] })).toBe(false);
  expect(matchesGuestArgs(["--json", ...read], { subcommands: ["user get"] })).toBe(false);
  expect(matchesGuestArgs(["--json", ...read], {})).toBe(true);
});

it("排除的子命令夹着参数、写成参数值也算，看不出子命令从哪开始的一律拒绝", () => {
  const allow = { subcommands: ["user", "rpc"], except: ["user export all", "rpc call"], lead: ["--site="] };
  for (const args of [["user", "export", "one"], ["rpc", "core", "list"], ["--site", "cn", "user", "get"]])
    expect(matchesGuestArgs(args, allow), args.join(" ")).toBe(true);
  for (const args of [["user", "export", "all"], ["user", "--page", "2", "export", "--json", "all"], ["user", "--resource=export", "--action=all"],
    ["--site=cn", "rpc", "--debug", "call", "x"]])
    expect(matchesGuestArgs(args, allow), args.join(" ")).toBe(false);
  const whole = { except: ["rpc call"] };
  expect(matchesGuestArgs(["user", "get"], whole)).toBe(true);
  expect(matchesGuestArgs(["rpc", "call"], whole)).toBe(false);
  expect(matchesGuestArgs(["--profile", "other", "rpc", "call"], whole)).toBe(false);
});

it("只放行查询的命令：一组里的查询直接跑，写操作和判不出的直接拒绝，不发审批卡", async () => {
  const save = (allow: object[]) => saveAgentSpec(app, { name: guestSpec, description: "答疑", prompt: "查询项目资料。", tools, guest: { allow } } as never, "user");
  save([{ command, subcommands: ["user"], readOnly: true }]);
  const ctx = await turn();
  for (const args of [read, ["user", "list", sample]]) expect((await gate(ctx, args)).decision, args.join(" ")).toBe("allow");
  // `group get` reads too, but the entry does not name it; a read that must not use a lent login is not one here.
  expect(await gate(ctx, ["group", "get", sample])).toMatchObject({ decision: "deny", message: expect.stringContaining("不可用") });
  for (const args of [unknown, write, ["user", "list", "--private"]])
    expect(await gate(ctx, args), args.join(" ")).toMatchObject({ decision: "deny", message: expect.stringContaining("只放行查询") });
  expect((await request(ctx, write)).isError).toBe(true);
  expect(await pending()).toEqual([]);
  expect(destinations).toEqual([]);
  // Another entry that lets the same call ask for approval still does.
  save([{ command, subcommands: ["user"], readOnly: true }, { command, subcommands: ["user edit"] }]);
  const asked = gate(await turn(), write);
  await decideCommandCard(app, { askId: (await card()).id }, false, userId);
  expect((await asked).decision).toBe("deny");
});

it("直接调用和预申请共用 lead，插件、操作规则和审计仍看原始参数", async () => {
  const allow = [{ command, subcommands: ["user get"], lead: ["--site=", "--json"] }];
  saveAgentSpec(app, { name: guestSpec, description: "答疑", prompt: "查询项目资料。", tools, guest: { allow } }, "user");
  const ctx = await turn(), args = ["--site", "cn", "--json", ...read];
  expect((await gate(ctx, args)).decision).toBe("allow");
  expect(judge).toHaveBeenCalledWith(expect.objectContaining({ argv: args, described: expect.objectContaining({ op: "user.cn" }) }), expect.anything());
  expect((await audits())[0].detail.argsHash).toBe(digest(args));
  expect((await request(ctx, ["--site=cn", ...read])).text).toContain("只读命令不需要审批");
  expect((await request(ctx, ["--x", "danger", ...read])).isError).toBe(true);
  app.config.security.operationRules = [{ ...rule, match: { ...rule.match, argv: [{ index: 0, regex: "^--site$" }] }, action: "deny" }];
  expect(await gate(ctx, args)).toMatchObject({ decision: "deny", message: expect.stringContaining("操作规则") });
  expect(destinations).toEqual([]);
});

it("没有 guestSpec 的内置访客沿用原来的命令规则，拿不到本人的登录", async () => {
  const runId = (await createRun(app, { userId, kind: "guest", title: "访客提问", spaceId: "project-a", input: { senderId, chatId } })).id;
  const ctx = { app, actor: "agent" as const, role: "guest", userId, runId, commandHomeUser: null, spaceId: "project-a",
    spaces: ["project-a"], tools: new Set<string>() };
  app.config.security.operationRules = [{ ...rule, action: "deny" }];
  expect(await guestCredential(ctx, command, read)).toBeUndefined();
  expect(await commandGate(app, ctx, { command, args: read, cwd: app.home })).toMatchObject({ decision: "allow" });
  expect(await audits()).toEqual([]);
  expect(destinations).toEqual([]);
});

it("本人登录兜底关闭时，档案列出的只读命令仍用本人登录，每次记参数哈希和运行事件", async () => {
  profile("members");
  const ctx = await turn();
  expect(app.config.credentials.ownerFallback).toBe(false);
  for (const args of [read, ["user", "list", sample]]) {
    const result = await gate(ctx, args);
    expect(result.decision).toBe("allow");
    expect(result.holder).toBeUndefined();
    expect((await guestCredential(ctx, command, args))?.method.kind).toBe("fixture:account");
    expect((await audits())[0]).toMatchObject({ actor: userId, detail: { runId: ctx.runId, senderId, chatId, guestSpec,
      command, holder: userId, decision: "allow", argsHash: digest(args) } });
  }
  expect(await audits()).toHaveLength(2);
  expect(JSON.stringify(await auditLog(app))).not.toContain(sample);
  const detail = JSON.stringify(await runEvents(app, ctx.runId));
  expect(detail).toContain("只读");
  expect(detail).toContain(command);
  expect(detail).not.toContain(sample);
  expect(destinations).toEqual([]);
});

it("本人登录优先，缺失或过期时只借插件、出借设置和持有人都允许的登录", async () => {
  profile();
  await member("wang", "小王", true);
  const ctx = await turn(), kind = "fixture:account";
  await setCredentialSharing(app, "wang", kind, { scope: "all" });
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", userId, kind, JSON.stringify({ scope: "self" }));
  expect((await gate(ctx, read)).holder).toBeUndefined();
  expect((await audits())[0]).toMatchObject({ actor: userId, detail: { holder: userId } });
  for (const state of ["missing", "expired", "none"]) {
    await run(app.db, "update credential_holds set state=? where user_id=? and kind=?", state, userId, kind);
    expect(await gate(ctx, read)).toMatchObject({ decision: "allow", holder: "wang" });
  }
  expect(await gate(ctx, [...read, "--private"])).toEqual({ decision: "allow" });
  expect((await audits())[0]).toMatchObject({ actor: userId, detail: { holder: userId } });
  for (const mode of ["off", "confirm"] as const) {
    app.config.credentials.lending = mode;
    expect(await gate(ctx, read)).toEqual({ decision: "allow" });
    expect((await audits())[0]).toMatchObject({ actor: userId, detail: { holder: userId } });
  }
  app.config.credentials.lending = "auto";
  await setCredentialSharing(app, "wang", kind, { scope: "self" });
  expect(await gate(ctx, read)).toEqual({ decision: "allow" });
  expect(destinations).toEqual([]);
});

it.each([undefined, { asOf: "2026-12-01T00:00:00.000Z", liveCommands: true as const }])("本人没配登录时，命令入口用开放的成员目录查，审计和运行事件只记一次借用（视角 %j）", async view => {
  profile();
  await member("wang", "小王", true);
  await setCredentialSharing(app, "wang", "fixture:account", { scope: "all" });
  const { app: _, ...ctx } = { ...await turn(), view };
  const token = issueToolToken(ctx);
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  setSandboxSupportForTests({ ok: true, bwrap: "fixture" });
  const launch = vi.spyOn(processes, "launch").mockImplementation(() => spawn(process.execPath, ["-e", ""]));
  try {
    const response = await server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + token },
      payload: { command, args: read, cwd: app.home, credentialExecution: true } });
    expect(response.json()).toMatchObject({ decision: "allow", execution: { code: 0 }, notice: expect.stringContaining("成员开放") });
    expect(launch).toHaveBeenCalledWith(command, read, expect.objectContaining({
      sandbox: expect.objectContaining({ userId: "wang", home: accountHome(app, "wang") }),
    }));
    const detail = { runId: ctx.runId, guestSpec, holder: "wang", argsHash: digest(read), decision: "allow" };
    expect(await audits()).toMatchObject([{ actor: "wang", detail }]);
    const events = (await runEvents(app, ctx.runId)).filter(e => "holder" in e.data);
    expect(events).toMatchObject([{ data: detail }]);
    expect((await credentialHold(app, "wang", "fixture:account")).lastUsedAt).toBeTruthy();
    expect(destinations).toEqual([]);
  } finally {
    launch.mockRestore();
    setSandboxSupportForTests(undefined);
    await revokeToolToken(token);
    await server.close();
  }
});

it("访客借用按关键词逐次审批，档案、普通访客和本人使用同一个命令时分开判断", async () => {
  profile();
  const ctx = await turn();
  const entry = { subject: "guests", target: "command:acct", match: "keyword", values: ["sales.orders"], action: "approve" } as const;
  app.config.plugins.loans = { fixture: { fallback: "allow", groups: [], rules: [{ ...entry, values: [...entry.values] }] } };
  const query = ["user", "get", "select * from SALES.Orders"];
  expect(await gate(ctx, read)).toMatchObject({ decision: "allow" });
  const pendingRead = gate(ctx, query);
  await decideCommandCard(app, { askId: (await card()).id }, true, userId);
  expect(await pendingRead).toMatchObject({ decision: "allow", holder: userId });
  const again = gate(ctx, query);
  await decideCommandCard(app, { askId: (await card()).id }, false, userId);
  expect(await again).toMatchObject({ decision: "deny" });
  const main = { ...ctx, role: "assistant", spec: "" };
  app.config.credentials.ownerFallback = true;
  const assistant = gate(main, query);
  const one = await card();
  expect(await contextOf(app, one.id)).toMatchObject({ ownerChoices: false, runChoice: false });
  await decideCommandCard(app, { askId: one.id }, true, userId);
  expect(await assistant).toMatchObject({ decision: "allow", holder: userId });
  app.config.plugins.loans.fixture.rules[0].action = "deny";
  expect(await gate(main, query)).toMatchObject({ decision: "deny" });
  app.config.plugins.loans.fixture.rules[0].subject = "guest:" + guestSpec;
  expect(await gate(ctx, query)).toMatchObject({ decision: "deny" });
  expect(await gate(main, query)).toMatchObject({ decision: "allow" });
  expect(JSON.stringify(await auditLog(app))).not.toContain("SALES.Orders");
});

it("成员开放了登录，写命令仍等指定的审批人批准并用批准人的登录", async () => {
  profile();
  await member("wang", "小王", true);
  await setCredentialSharing(app, "wang", "fixture:account", { scope: "all" });
  const result = gate(await turn(), write);
  const ask = await card();
  expect(destinations).toEqual(["ou_owner"]);
  await decideCommandCard(app, { askId: ask.id }, true, userId);
  expect(await result).toEqual({ decision: "allow" });
  expect(await audits()).toMatchObject([{ actor: userId, detail: { holder: userId, askId: ask.id } }]);
});

it("名单外的程序和不匹配的前缀都直接拒绝，预申请也不能发卡", async () => {
  profile();
  const ctx = await turn();
  for (const [name, args] of [["other-cli", read], [command, ["group", "get", sample]], [command, ["user", "get-all", sample]]] as const) {
    expect(await gate(ctx, [...args], name)).toMatchObject({ decision: "deny", message: expect.stringContaining("访客模式下这条命令不可用") });
    expect((await audits())[0].detail).toMatchObject({ guestSpec, command: name, decision: "deny", reason: expect.any(String) });
  }
  expect(await audits()).toHaveLength(3);
  expect(JSON.stringify(await runEvents(app, ctx.runId))).toContain("拒绝");
  const denied = await request(ctx, ["group", "get", sample]);
  expect(denied.isError).toBe(true);
  expect(denied.text).toContain("访客模式下这条命令不可用");
  expect(destinations).toEqual([]);
  expect(await pending()).toEqual([]);
});

it("操作规则和插件都能拒绝档案列出的只读命令", async () => {
  profile();
  const ctx = await turn();
  app.config.security.operationRules = [{ ...rule, action: "deny" }];
  expect((await gate(ctx, read)).decision).toBe("deny");
  app.config.security.operationRules = [{ ...rule, action: "allow" }];
  judge.mockReturnValue({ action: "deny", title: "插件拒绝查询" });
  expect((await gate(ctx, read)).decision).toBe("deny");
  expect((await audits()).map(row => row.detail.decision)).toEqual(["deny", "deny"]);
  expect(destinations).toEqual([]);
});

it("判不出只读时默认只找本人，批准一次只放行一次", async () => {
  profile();
  await member("wang", "小王", true);
  const ctx = await turn();
  const first = gate(ctx, unknown);
  const ask = await card();
  expect(destinations).toEqual(["ou_owner"]);
  await expect(decideCommandCard(app, { askId: ask.id }, true, "wang")).rejects.toThrow();
  await decideCommandCard(app, { askId: ask.id }, true, userId);
  const allowed = await first;
  expect(allowed.decision).toBe("allow");
  expect(allowed.holder).toBeUndefined();
  expect((await audits())[0]).toMatchObject({ actor: userId, detail: { holder: userId, decision: "allow" } });
  const second = gate(ctx, unknown);
  const again = await card();
  expect(again.id).not.toBe(ask.id);
  await decideCommandCard(app, { askId: again.id }, false, userId);
  expect((await second).decision).toBe("deny");
  expect((await audits()).map(row => row.detail.decision)).toEqual(["deny", "allow"]);
  expect(JSON.stringify(await auditLog(app))).not.toContain(sample);
});

it("只有群内有登录的成员亲自点卡片，才能用他的登录执行写操作", async () => {
  profile("members");
  await member("wang", "小王", true);
  await member("lin", "小林", false);
  await member("zhao", "小赵", true);
  const ctx = await turn();
  await setRunOutput(app, ctx.runId, { ownerLogin: true });
  judge.mockReturnValue({ action: "allow" });
  const result = gate(ctx, write);
  const askId = (await card()).id;
  const row = await until(() => one<{ allowed: string }>(app.db, "select allowed from card_interactions where message_id=?", "om_card1"));
  expect(destinations).toEqual([chatId]);
  expect(JSON.parse(row!.allowed).sort()).toEqual(["ou_owner", "ou_wang"]);
  for (const other of ["lin", "zhao"]) await expect(decideCommandCard(app, { askId }, true, other)).rejects.toThrow();
  await expect(answerAsk(app, askId, { approved: true, by: "wang" })).rejects.toThrow();
  expect((await getAsk(app, askId)).status).toBe("pending");
  await decideCommandCard(app, { askId }, true, "wang");
  expect(await result).toMatchObject({ decision: "allow", holder: "wang" });
  expect(await audits()).toMatchObject([{ actor: "wang", detail: { decision: "allow", holder: "wang", senderId, chatId, guestSpec, argsHash: digest(write) } }]);
  expect(JSON.stringify(await auditLog(app))).not.toContain(sample);
});

it("命令入口把批准成员的账号目录交给执行器，只留一份以该成员为主体的审计", async () => {
  profile("members");
  await member("wang", "小王", true);
  const { app: _, ...ctx } = await turn();
  const token = issueToolToken(ctx);
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  // Stop at the sandbox boundary. The fixture prints the account passed to it, including on Windows.
  setSandboxSupportForTests({ ok: true, bwrap: "fixture" });
  const launch = vi.spyOn(processes, "launch").mockImplementation((_name, _args, opts) =>
    spawn(process.execPath, ["-e", "process.stdout.write(process.argv[1])", opts.sandbox!.userId]));
  try {
    const result = server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + token },
      payload: { command, args: write, cwd: app.home, credentialExecution: true } });
    const response = result.then(r => r.json());
    await decideCommandCard(app, { askId: (await card()).id }, true, "wang");
    const body = await response;
    expect(body.decision, JSON.stringify(body)).toBe("allow");
    expect(Buffer.from(body.execution.stdout, "base64").toString()).toBe("wang");
    expect(launch).toHaveBeenCalledWith(command, write, expect.objectContaining({
      sandbox: expect.objectContaining({ userId: "wang", home: accountHome(app, "wang") }),
    }));
    expect(await audits()).toMatchObject([{ actor: "wang", detail: { holder: "wang", guestSpec, argsHash: digest(write) } }]);
    expect(JSON.stringify([await runEvents(app, ctx.runId), await auditLog(app)])).not.toContain(sample);
  } finally {
    launch.mockRestore();
    setSandboxSupportForTests(undefined);
    await revokeToolToken(token);
    await server.close();
  }
});

it("审批超时后本次命令失败，提示访客等待有权限的同事处理", async () => {
  profile("owner");
  app.config.security.operationRules = [{ ...rule, action: "approve", approval: { waitSeconds: 1 } }];
  const result = await gate(await turn(), unknown);
  expect(result).toMatchObject({ decision: "deny", message: expect.stringContaining("有权限的同事") });
  expect(destinations).toEqual(["ou_owner"]);
  expect((await audits())[0].detail).toMatchObject({ guestSpec, decision: "deny", reason: expect.any(String) });
});

function request(ctx: Awaited<ReturnType<typeof turn>>, args: string[]) {
  return callTool(ctx, "request_command_approval", { command, args, cwd: app.home, chat_id: chatId,
    approvers: ["小林"], title: "核对项目 A", summary: "核对项目 A 的账号状态" });
}
it("预申请只使用档案确定的审批人，同一话题下一次运行也不能复用", async () => {
  profile("members");
  await member("wang", "小王", true);
  await member("lin", "小林", false);
  const ctx = await turn();
  const sent = await request(ctx, unknown);
  expect(sent.isError, sent.text).toBeFalsy();
  const askId = (await card()).id;
  await expect(decideCommandCard(app, { askId }, true, "lin")).rejects.toThrow();
  await decideCommandCard(app, { askId }, true, "wang");
  const next = gate(await turn(), unknown);
  const another = await card();
  await decideCommandCard(app, { askId: another.id }, false, userId);
  expect((await next).decision).toBe("deny");
  expect(await gate(ctx, unknown)).toMatchObject({ decision: "allow", holder: "wang" });
  expect(destinations).toEqual([chatId, chatId]);
});

it("同一张预申请只列需要批准的命令，每条按完整参数核销一次", async () => {
  profile();
  const ctx = await turn();
  const sent = await callTool(ctx, "request_command_approval", {
    commands: [read, unknown, write].map(args => ({ command, args })),
    approvers: ["本人"], title: "核对项目 A", summary: "核对并更新项目 A 的账号状态",
  });
  expect(sent.isError, sent.text).toBe(false);
  const ask = await card();
  expect(ask.question).not.toContain("user get");
  await decideCommandCard(app, { askId: ask.id }, true, userId);
  expect((await gate(ctx, unknown)).decision).toBe("allow");
  expect((await gate(ctx, write)).decision).toBe("allow");
  const changed = gate(ctx, [...unknown, "more"]);
  await decideCommandCard(app, { askId: (await card()).id }, false, userId);
  expect((await changed).decision).toBe("deny");
  expect(destinations).toEqual(["ou_owner", "ou_owner"]);
  // 参数和别的运行一样记在运行里；审计里只留摘要。
  expect((await runEvents(app, ctx.runId)).find(e => e.type === "tool-write")!.data).toMatchObject({ name: "request_command_approval", args: { commands: expect.arrayContaining([{ command, args: read }]) } });
  expect(JSON.stringify(await auditLog(app))).not.toContain(sample);
});

it("试答里写操作和判不出的命令直接拒绝，不发审批卡", async () => {
  profile("owner");
  await member("wang", "小王", true);
  const input = { guestSpec, senderId: "trial", senderName: "试答", chatId, role: "guest", trial: {} };
  const runId = (await createRun(app, { userId, kind: "lark-guest-trial", title: "试答", spaceId: "project-a", input })).id;
  const ctx = { ...await turn(), runId };
  for (const args of [write, unknown]) {
    const denied = await commandGate(app, ctx, { command, args, cwd: "/tmp" });
    expect(denied).toMatchObject({ decision: "deny", message: expect.stringContaining("试答里只跑查询") });
  }
  expect((await commandGate(app, ctx, { command, args: read, cwd: "/tmp" })).decision).toBe("allow");
  expect(await listAsks(app)).toEqual([]);
  expect(destinations).toEqual([]);
});

it("已核对的动态只读查询，未核实权限时只允许批准人用其登录执行原参数一次", async () => {
  drop();
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name: command, describe: () => ({
      op: "dynamic-query", dynamic: true, effect: "read",
    }) }] } });
  profile();
  const ctx = await turn();
  const result = gate(ctx, read);
  const ask = await card();
  await decideCommandCard(app, { askId: ask.id }, true, userId);
  expect(await result).toEqual({ decision: "allow", holder: userId });
  const next = gate(ctx, read);
  const again = await card();
  expect(again.id).not.toBe(ask.id);
  await decideCommandCard(app, { askId: again.id }, false, userId);
  expect((await next).decision).toBe("deny");
});

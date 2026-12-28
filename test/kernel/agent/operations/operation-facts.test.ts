import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommandDescription, CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { addAskSink, answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { commandGate, gatePaths, requestCommandApproval, syncCommandGate } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { recordAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialCommand, pluginOutcome } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { confirmCredential, confirmOwnerWrite } from "../../../../src/kernel/agent/credentials/credential-confirm.ts";
import { credentialReadOnly, describeCall, listOperationFacts, setOperationFact } from "../../../../src/kernel/agent/commands/operation-facts.ts";
import { createRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { recordInteraction } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, OWNER } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const plugin = "fixture:account";
const name = "acme";
let dropSink: () => void;
let app: Awaited<ReturnType<typeof testApp>>, runId: string, drop: (() => void) | undefined;
const description = vi.fn<NonNullable<CredentialCommand["describe"]>>();
const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>();
const outcome = vi.fn<NonNullable<CredentialCommand["outcome"]>>();
const legacy = vi.fn<NonNullable<CredentialCommand["readOnlyCall"]>>();
const facts = () => listOperationFacts(app, OWNER);
const fact = async (op: string) => (await facts()).find(f => f.op === op);
const command = (op: string, target = "project-a") => ({ command: name, args: [op, target], cwd: app.home });
const call = (op: string) => ({ command: name, argv: [op], cwd: app.home, member: "member", runId });
const context = (member = OWNER, guest = false) => ({
  app, runId, userId: member, commandHomeUser: guest ? null : member, actor: "agent" as const, role: "assistant", spaceId: "personal", spaces: [], tools: null,
});
const gate = (op: string, guest = false, member = OWNER, target?: string) => commandGate(app, context(member, guest), command(op, target));
const pending = () => listAsks(app, { status: "pending" });
async function card() {
  await vi.waitFor(async () => expect(await pending()).toHaveLength(1));
  return (await pending())[0]!;
}

beforeEach(async () => {
  app = await testApp();
  dropSink = addAskSink({ show: async () => true });
  app.config.credentials.ownerFallback = true;
  app.config.credentials.lending = "auto";
  await createUser(app, { id: "member", name: "示例成员" });
  runId = (await createRun(app, { userId: "owner", kind: "ask", title: "查询项目" })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  description.mockReset().mockImplementation(c => ({ op: c.argv[0]!, effect: "unknown", label: "查询项目", why: "命令接收动作名称" }));
  judge.mockReset().mockReturnValue(null);
  outcome.mockReset().mockReturnValue(null);
  legacy.mockReset().mockReturnValue(true);
  drop = await registerCredential("fixture", {
    id: "account", name: "示例", login: async () => ({ user: "fixture" }),
    provides: { commands: [{ name, describe: description, judge, outcome, readOnlyCall: legacy, readOnly: [{ subcommand: ["declared"] }] }] },
  });
});
afterEach(() => {
  drop?.();
  dropSink();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("describe 校验形状、单行键和字数，异常及超时退回旧钩子", async () => {
  const entry = credentialCommand(name)!;
  const input = call("search");
  const bad = [null, [], "read", {}, { op: "get" }, { op: "get", effect: "other" },
    ...["", "a".repeat(301), "get\n", "get\nput", "get\rput", "get\0put", "get\x7fput", "get\u2028put"].map(op => ({ op, effect: "read" })),
    ...[{ lendable: "no" }, { label: "a".repeat(121) }, { why: "a".repeat(201) }, { extra: true }].map(e => ({ op: "get", effect: "read", ...e }))];
  for (const answer of bad) {
    description.mockReturnValueOnce(answer as CommandDescription);
    expect(await describeCall(app, entry, input)).toBeNull();
  }
  description.mockImplementationOnce(() => { throw new Error("fixture"); });
  expect(await describeCall(app, entry, input)).toBeNull();
  vi.useFakeTimers();
  try {
    description.mockImplementationOnce(() => new Promise(() => {}));
    const result = describeCall(app, entry, input);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBeNull();
  } finally { vi.useRealTimers(); }
  expect(await facts()).toEqual([]);
  expect((await credentialReadOnly(app, entry, input, null)).read).toBe(true);
  expect(legacy).toHaveBeenCalledWith({ ...input, cwd: "" }, expect.objectContaining({ userId: OWNER }));
});

it("含 describe 的命令离线时走拒绝分支", () => {
  syncCommandGate(app.home, []);
  const out = spawnSync(process.execPath, [gatePaths(app.home).script, name, "search"],
    { env: { ...process.env, OMEM_TOKEN: "", OMEM_URL: "" }, cwd: app.home });
  expect(out.status).toBe(126);
  expect(String(out.stderr)).toContain("没有 omem 运行的令牌");
});

it("静态只读遇到明确写入时不免审批，本人对操作的明确认定仍优先", async () => {
  const entry = credentialCommand(name)!, input = call("declared");
  const check = async () => credentialReadOnly(app, entry, input, await describeCall(app, entry, input));
  const unattended = () => commandGate(app, context(OWNER, true), command("declared"), undefined, true);
  expect((await unattended()).decision).toBe("allow"); // The description has no opinion.
  description.mockReturnValue({ op: "declared", effect: "write" });
  expect((await check()).read).toBe(false);
  expect((await unattended()).decision).toBe("deny");
  await setOperationFact(app, OWNER, { plugin, op: "declared", effect: "read" });
  expect((await check()).read).toBe(true);
  expect((await unattended()).decision).toBe("allow");
  expect(legacy).not.toHaveBeenCalled();
  expect(await pending()).toEqual([]);
});

it("替同事用本人登录时，静态只读也不能跳过本次禁止自动出借的限制", async () => {
  description.mockReturnValue({ op: "declared", effect: "read", lendable: false });
  const unattended = () => commandGate(app, context(OWNER, true), command("declared"), undefined, true);
  expect((await unattended()).decision).toBe("deny");
  const once = gate("declared", true);
  const ask = await card();
  expect(ask.userId).toBe(OWNER);
  expect(ask.options.map(o => o.label).join()).not.toContain("只读");
  await answerAsk(app, ask.id, { by: OWNER, approved: true, choice: 0 });
  expect((await once).decision).toBe("allow");
  const again = gate("declared", true);
  await answerAsk(app, (await card()).id, { by: OWNER, approved: false });
  expect((await again).decision).toBe("deny");
  await setRunOutput(app, runId, { ownerLogin: true });
  expect((await unattended()).decision).toBe("allow");
  judge.mockReturnValue({ action: "deny" });
  expect((await unattended()).decision).toBe("deny");
});

it("认定优先于插件与静态声明，每次调用的 lendable 约束仍生效，待认定按分钟计数", async () => {
  const entry = credentialCommand(name)!;
  const input = call("declared");
  const check = async () => credentialReadOnly(app, entry, input, await describeCall(app, entry, input));
  expect((await check()).read).toBe(true);
  expect((await check()).read).toBe(true);
  expect(await fact("declared")).toMatchObject({ effect: null, seen: 1, label: "查询项目", why: "命令接收动作名称" });
  expect(legacy).not.toHaveBeenCalled();
  await run(app.db, "update operation_facts set last_seen_at=? where plugin=? and op=?", "2000-01-01T00:00:00.000Z", plugin, "declared");
  await check();
  expect((await fact("declared"))?.seen).toBe(2);
  await setOperationFact(app, OWNER, { plugin, op: "declared", effect: "write" });
  description.mockReturnValue({ op: "declared", effect: "read" });
  expect(await describeCall(app, entry, input)).toMatchObject({ effect: "write", declared: "read", source: "owner" });
  expect((await check()).read).toBe(false);
  description.mockReturnValue({ op: "declared", effect: "write" });
  await setOperationFact(app, OWNER, { plugin, op: "declared", effect: "read" });
  expect((await check()).read).toBe(true);
  description.mockReturnValue({ op: "declared", effect: "read", lendable: false });
  expect((await check()).read).toBe(false);
  expect(description.mock.lastCall?.[1].userId).toBe(OWNER);
  await pluginOutcome(app, entry, { command: name, args: ["declared"], runId, holder: "member", code: 0, output: "" });
  expect(outcome.mock.lastCall?.[0].described).toEqual({ op: "declared", effect: "read", source: "owner" });
  expect(outcome.mock.lastCall?.[1].userId).toBe("member");
  // A call that cannot run on someone else's login still reaches the owner's card, without the "remember as read" choice.
  const waiting = gate("declared", true);
  const ask = await card();
  expect(ask.options.map(o => o.label).join()).not.toContain("只读");
  await answerAsk(app, ask.id, { by: OWNER, approved: false });
  expect((await waiting).decision).toBe("deny");
  description.mockReturnValue({ op: "fresh", effect: "unknown", lendable: false });
  const again = gate("fresh", true);
  const plain = await card();
  expect(plain.options.map(o => o.label).join()).not.toContain("只读");
  await answerAsk(app, plain.id, { by: OWNER, approved: true, choice: 0 });
  expect((await again).decision).toBe("allow");
  expect((await fact("fresh"))?.effect ?? null).toBeNull();
});

it.each([
  ["read", 0, true, "read"], ["write", 1, true, "write"], ["run", 2, true, null], ["deny", undefined, false, null],
] as const)("替同事运行的卡片选 %s", async (op, choice, approved, effect) => {
  const waiting = gate(op, true);
  const ask = await card();
  expect(ask.question).toContain(`acme ${op} project-a`);
  expect(ask.options.map(o => o.label)).toEqual(["只读，以后这类直接跑", "会改东西，这次可以", "这次运行里都可以"]);
  await answerAsk(app, ask.id, { by: OWNER, approved, choice });
  expect((await waiting).decision).toBe(approved ? "allow" : "deny");
  expect((await fact(op))?.effect).toBe(effect);
  if (effect === "read") {
    expect((await gate(op, true, OWNER, "project-b")).decision).toBe("allow");
    expect((await fact(op))?.hits).toBe(1);
    expect(JSON.stringify(await runEvents(app, runId))).toContain("按本人的认定：只读（read）");
  }
  if (choice === 1) {
    const again = gate(op, true);
    const known = await card();
    expect(known.question).toContain("已认定为写操作");
    expect(known.options.map(o => o.label)).toEqual(["只这一次", "这次运行里的同类操作"]);
    await answerAsk(app, known.id, { by: OWNER, approved: false });
    expect((await again).decision).toBe("deny");
  }
  if (choice === 2) expect((await gate("other", true)).decision).toBe("allow");
  expect(await pending()).toEqual([]);
});

it.each([
  ["delete", 1, true, "read"], ["edit", 2, true, "write"], ["ignore", 0, true, null], ["cancel", undefined, false, null],
] as const)("插件性质待定卡片选 %s", async (op, choice, approved, effect) => {
  judge.mockReturnValue({ action: "approve", askEffect: true, reason: "需要确认性质" });
  const waiting = gate(op);
  const ask = await card();
  expect(ask.options.map(o => o.label)).toEqual(["只这一次", "只读，以后这类不用问", "是写操作"]);
  if (op === "delete") {
    testLarkConfig(app).ownerOpenId = "ou_owner";
    await recordInteraction(app, { messageId: "om_fact", chatId: null, conversationId: null, runId, purpose: "command-gate", allowed: ["ou_owner"], payload: { askId: ask.id } });
    const response = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_fact" }, action: { tag: "button", value: { action: "effect-read" } } });
    expect(response).toMatchObject({ toast: { type: "success" } });
    expect(JSON.stringify(response)).toContain("操作键含有常见的写操作动词");
    expect(JSON.stringify(await runEvents(app, runId))).toContain("操作键含有常见的写操作动词");
  } else await answerAsk(app, ask.id, { by: OWNER, choice, approved });
  expect((await waiting).decision).toBe(approved ? "allow" : "deny");
  expect((await fact(op))?.effect).toBe(effect);
  if (effect === "read") {
    expect((await gate(op)).decision).toBe("allow");
    expect(judge.mock.lastCall?.[0].described).toEqual({ op, effect: "read", source: "owner" });
    judge.mockReturnValue({ action: "deny", askEffect: true });
    expect((await gate(op)).decision).toBe("deny");
  }
  if (effect === "write") {
    const again = gate(op);
    const known = await card();
    expect(known.question).toContain("已认定为写操作");
    expect(known.options.map(o => o.label)).toEqual(["只这一次"]);
    await answerAsk(app, known.id, { by: OWNER, approved: false });
    expect((await again).decision).toBe("deny");
  }
});

it("网页答卡时立即记下认定，同键的其他待处理卡继续等待", async () => {
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const owner = await createApiToken(app, OWNER);
  const first = gate("search", true);
  const other = gate("search", true, OWNER, "project-b");
  try {
    await vi.waitFor(async () => expect(await pending()).toHaveLength(2));
    const a = (await pending()).find(ask => ask.question.includes("project-a"))!;
    const b = (await pending()).find(ask => ask.id !== a.id)!;
    const reply = await server.inject({ method: "POST", url: `/api/asks/${a.id}/answer`, headers: { authorization: "Bearer " + owner },
      payload: { approved: true, choice: 0 } });
    expect(reply.statusCode).toBe(200);
    expect(await fact("search")).toMatchObject({ effect: "read", source: "card", ask_id: a.id, run_id: runId });
    expect((await first).decision).toBe("allow");
    expect((await gate("search", true, OWNER, "project-c")).decision).toBe("allow");
    expect((await pending()).map(ask => ask.id)).toEqual([b.id]);
    await answerAsk(app, b.id, { by: OWNER, approved: false });
    expect((await other).decision).toBe("deny");
  } finally { await server.close(); }
});

it("成员审批卡不提供性质选项", async () => {
  judge.mockReturnValue({ action: "approve", approver: "caller", askEffect: true });
  const waiting = gate("search", false, "member");
  const ask = await card();
  expect(ask.userId).toBe("member");
  expect(ask.options.map(o => o.label)).toEqual(["只这一次"]);
  await expect(answerAsk(app, ask.id, { by: "member", approved: true, choice: 1 })).rejects.toThrow("没有这个选项");
  await answerAsk(app, ask.id, { by: "member", approved: true, choice: 0 });
  expect((await waiting).decision).toBe("allow");
  expect((await fact("search"))?.effect).toBeNull();
});

it("认定接口只接受本人，可筛选和撤销，批量校验与审计逐条保留", async () => {
  await describeCall(app, credentialCommand(name)!, call("search"));
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const owner = await createApiToken(app, OWNER), member = await createApiToken(app, "member");
  const tool = issueToolToken(context());
  const url = "/api/security/operation-facts";
  const rows = [{ plugin, op: "search", effect: "read" }, { plugin, op: "delete", effect: "write" }];
  const get = (key: string, query = "") => server.inject({ method: "GET", url: url + query, headers: { authorization: "Bearer " + key } });
  const put = (key: string, facts: unknown[]) => server.inject({ method: "PUT", url, headers: { authorization: "Bearer " + key }, payload: { facts } });
  try {
    for (const key of [member, tool]) {
      expect([401, 403]).toContain((await get(key)).statusCode);
      expect([401, 403]).toContain((await put(key, rows)).statusCode);
    }
    expect((await get(owner, "?effect=pending")).json().facts).toMatchObject([{ op: "search", effect: null }]);
    expect((await put(owner, [...rows, { plugin, op: "bad\nkey", effect: "read" }])).statusCode).toBe(400);
    expect((await fact("search"))?.effect).toBeNull();
    expect((await put(owner, rows)).statusCode).toBe(200);
    expect((await get(owner, "?plugin=fixture:account&effect=read")).json().facts).toMatchObject([{ op: "search", effect: "read", source: "settings" }]);
    expect((await put(owner, [{ ...rows[0], effect: null }])).statusCode).toBe(200);
    expect((await get(owner)).json().facts).toMatchObject([{ op: "delete", effect: "write" }, { op: "search", effect: null, seen: 1 }]);
    expect((await auditLog(app)).filter(e => e.action === "operation.fact").map(e => e.detail)).toMatchObject([
      { from: "read", to: null, askId: null }, { from: null, to: "write" }, { from: null, to: "read" },
    ]);
  } finally { await revokeToolToken(tool); await server.close(); }
});

it("动态调用忽略旧事实、静态只读、命令放行与插件 remember；真实闸门只收一次精确批准", async () => {
  description.mockImplementation(c => ({ dynamic: true, op: "shared", effect: c.argv[1] === "view" ? "read" : "unknown" }));
  await setOperationFact(app, OWNER, { plugin, op: "shared", effect: "read" });
  const rule = { id: "all-calls", revision: 1, enabled: true, match: { kind: "command" as const, executable: name } };
  app.config.security.operationRules = [{ ...rule, action: "allow" }];
  judge.mockReturnValue({ action: "allow", key: "all", remember: { setting: "skip", value: "all" } });
  const entry = credentialCommand(name)!;
  const input = call("declared");
  expect(await credentialReadOnly(app, entry, input, await describeCall(app, entry, input))).toEqual({ read: false, declared: undefined });
  expect((await gate("declared", false, "member", "view")).decision).toBe("allow");
  const edit = () => gate("declared", false, "member", "change");
  const request = edit();
  const first = await card();
  expect(first.options.map(o => o.label)).toEqual(["只这一次"]);
  await answerAsk(app, first.id, { by: OWNER, approved: true, choice: 0 });
  expect((await request).decision).toBe("allow");
  expect(await fact("shared")).toMatchObject({ hits: 0, seen: 0 });
  const repeat = edit();
  const second = await card();
  expect(second.id).not.toBe(first.id);
  await answerAsk(app, second.id, { by: OWNER, approved: false });
  expect((await repeat).decision).toBe("deny");
  app.config.security.operationRules.push({ ...rule, id: "block", action: "deny" });
  expect((await gate("declared", false, "member", "view")).decision).toBe("deny");
});

it("动态调用不复用窗口审批；插件拒绝优先于通用放行", async () => {
  description.mockReturnValue({ dynamic: true, op: "shared", effect: "write" });
  app.config.security.operationRules = [{ id: "wide", enabled: true, revision: 1, action: "approve",
    match: { kind: "command", executable: name }, approval: { approver: "owner", reuse: "window" } }];
  const first = gate("declared");
  const ask = await card();
  expect(ask.options.map(o => o.label)).toEqual(["只这一次"]);
  await answerAsk(app, ask.id, { by: OWNER, approved: true });
  expect((await first).decision).toBe("allow");
  const again = gate("declared");
  const fresh = await card();
  await answerAsk(app, fresh.id, { by: OWNER, approved: false });
  expect((await again).decision).toBe("deny");
  judge.mockReturnValue({ action: "deny", reason: "拒绝" });
  expect((await gate("declared")).decision).toBe("deny");
});

it("本人借用卡不再提供按操作名永久记为只读的按钮", async () => {
  const op = { dynamic: true as const, op: "shared", effect: "unknown" as const, declared: "unknown" as const, source: "plugin" as const, plugin };
  const wait = confirmOwnerWrite(app, runId, "member", "示例账号", "acme dynamic example", new AbortController().signal, op);
  const ask = await card();
  expect(ask.options.map(o => o.label)).toEqual(["用我的账号执行这一次", "不行"]);
  await answerAsk(app, ask.id, { by: OWNER, choice: 1 });
  expect(await wait).toBe(false);
  expect(await fact("shared")).toBeUndefined();
});

it("严格描述的错误或无效值阻断，而显式 null 保留普通路径", async () => {
  drop?.();
  drop = await registerCredential("fixture", { id: "account", name: "示例", login: async () => ({ user: "fixture" }),
    provides: { commands: [{ name, describe: description, strictDescribe: true }] } });
  app.config.security.operationRules = [{ id: "pass", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: name } }];
  description.mockRejectedValueOnce(new Error("fixture"));
  expect((await gate("declared")).decision).toBe("deny");
  description.mockReturnValueOnce({ op: "x", effect: "read", dynamic: true, resource: "multi\nline" });
  expect((await gate("declared")).decision).toBe("deny");
  vi.useFakeTimers();
  try {
    description.mockImplementationOnce(() => new Promise(() => {}));
    const timed = gate("declared");
    await vi.advanceTimersByTimeAsync(3000);
    expect((await timed).decision).toBe("deny");
  } finally { vi.useRealTimers(); }
  description.mockReturnValueOnce(null);
  expect((await gate("declared")).decision).toBe("allow");
});

it("范围未知的读取必须由持有人按原参数同意一次，不消费任务级授权", async () => {
  const exact = (argsHash: string) => confirmCredential(app, runId, "member", OWNER, plugin, "opaque-project", "acme view",
    new AbortController().signal, undefined, () => true, { argsHash, unverified: true });
  await run(app.db, "insert into credential_run_grants(root,requester,holder,kind,resource) values(?,?,?,?,?)",
    runId, "member", OWNER, plugin, "opaque-project");
  const wait = exact("first");
  const ask = await card();
  expect(ask.question).toContain("未能核实");
  expect(ask).toMatchObject({ kind: "approval", options: [] });
  await expect(answerAsk(app, ask.id, { by: "member", approved: true })).rejects.toThrow();
  await answerAsk(app, ask.id, { by: OWNER, approved: true });
  expect(await wait).toBe(true);
  const again = exact("first");
  const repeat = await card();
  await answerAsk(app, repeat.id, { by: OWNER, approved: false });
  expect(await again).toBe(false);
  expect(await exact("first")).toBe(false);
  const changed = exact("second");
  const next = await card();
  await answerAsk(app, next.id, { by: OWNER, approved: true });
  expect(await changed).toBe(true);
});

it("没有自己账号的访客，动态只读但权限未知时必须由持有人逐条批准", async () => {
  const resource = "opaque-project";
  description.mockImplementation(c => ({ dynamic: true, op: "query:" + c.argv.at(-1), effect: "read", resource }));
  app.config.security.operationRules = [{ id: "batch", enabled: true, revision: 1, action: "allow", match: { kind: "command", executable: name } }];
  const query = (target = "project-a") => commandGate(app, context(OWNER, true), {
    ...command("declared", target), credentialExecution: true,
  });
  const first = query();
  const ask = await card();
  expect(ask.options.map(o => o.label)).toEqual(["只这一次"]);
  await answerAsk(app, ask.id, { by: OWNER, choice: 0, approved: true });
  expect(await first).toEqual({ decision: "allow", holder: OWNER });
  const second = query("project-b");
  const next = await card();
  expect(next.id).not.toBe(ask.id);
  await answerAsk(app, next.id, { by: OWNER, approved: false });
  expect((await second).decision).toBe("deny");
  await recordAccess(app, plugin, resource, OWNER, false, "precheck");
  expect(await query()).toMatchObject({ decision: "deny", message: expect.stringContaining("没有这个查询目标") });
  expect(await pending()).toEqual([]);
  expect((await auditLog(app)).filter(e => e.action === "credentials.command")).toEqual([]);
});

it("提前审批动态调用不能省略目录，即使已有命令级放行规则", async () => {
  app.config.security.operationRules = [{ id: "wide", revision: 1, enabled: true, action: "allow", match: { kind: "command", executable: name } }];
  description.mockReturnValue({ dynamic: true, op: "query", effect: "unknown" });
  const ctx = context();
  await expect(requestCommandApproval(ctx, { calls: [{ command: name, args: ["declared", "change"] }], chatId: "chat", target: {},
    approvers: ["owner"], title: "申请", summary: "仅限一次" })).rejects.toThrow("请写明执行目录");
  expect(await pending()).toEqual([]);
});

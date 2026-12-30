import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommandDescription, CommandJudgeCall, CommandVerdict, CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGate, commandGateDir, decideCommandCard } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { chainOf, contextOf, latestPre, preCommands } from "../../../../src/kernel/agent/command-gate/requests.ts";
import { __testHandlers, getRun, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { callTool, contextToolNames, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { operationRuleSchema } from "../../../../src/core/config.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

/**
 * request_command_approval (src/kernel/agent/commands/command-gate.ts): one host-made card in the business chat, approved by
 * the people named on it; the gate then lets exactly that call through, on whose login the approver decides.
 */
const name = "sample-save", kind = "fixture:account", args = ["save", "--id", "42"];
const linuxSandbox = process.platform === "linux" && sandboxSupport().ok;
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, ownerHome: string, drop: () => void, cwd: string;
let posted: { kind: string; to: string; card: any }[], patched: any[];
const judge = vi.fn<(call: { member: string; argv: readonly string[] }) => CommandVerdict | null>();
const describeCall = vi.fn<(call: CommandJudgeCall) => CommandDescription | null>();

beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "preapproval-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  cwd = app.home;
  await createUser(app, { id: "xiaowang", name: "小王" });
  await linkIdentity(app, "xiaowang", "lark", "ou_wang");
  await createUser(app, { id: "xiaolin", name: "小林" });
  await linkIdentity(app, "xiaolin", "lark", "ou_lin");
  await createUser(app, { id: "xiaozhao", name: "小赵" });
  judge.mockReset().mockImplementation(() => ({ action: "approve", approver: "caller", title: "示例写操作", reason: "写动词 save" }));
  describeCall.mockReset().mockReturnValue(null);
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check: async () => ({ state: "ok" }),
    provides: { commands: [{ name, judge: (call) => judge(call), describe: call => describeCall(call),
      outcome: call => call.argv.includes("46") ? { reason: "denied", applyUrl: "https://example.test/private" } : null,
      state: [".sample"] }] } } as CredentialDef, () => ({}), app);
  commandGateDir(app);
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  writeFileSync(join(bin, name), `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const login = path.join(process.env.HOME, ".sample", "fixture-account");
if (process.argv.includes("45")) { console.error("private-output"); process.exit(7); }
console.log(JSON.stringify({ args: process.argv.slice(2), login: fs.existsSync(login) ? fs.readFileSync(login, "utf8") : null }));
`, { mode: 0o755 });
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  mkdirSync(join(ownerHome, ".sample"));
  writeFileSync(join(ownerHome, ".sample", "fixture-account"), "sample-owner");
  posted = []; patched = [];
  setLarkClient({ im: { messageReaction: { create: async () => ({ code: 0, data: { reaction_id: "reaction" } }) }, message: {
    create: async (a: any) => (posted.push({ kind: "create", to: a.data.receive_id, card: JSON.parse(a.data.content) }), { code: 0, data: { message_id: `om_card${posted.length}` } }),
    reply: async (a: any) => (posted.push({ kind: "reply", to: a.path.message_id, card: JSON.parse(a.data.content) }), { code: 0, data: { message_id: `om_card${posted.length}` } }),
    patch: async (a: any) => (patched.push(JSON.parse(a.data.content)), { code: 0 }),
    get: async (a: any) => ({ code: 0, data: { items: [{ chat_id: a.path.message_id === "om_elsewhere" ? "oc_other" : "oc_duty" }] } }),
  } } } as never);
  // A rule's agent run, as the owner (the owner made the rule).
  runId = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "值班处理", input: {} })).id;
  token = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: null, tools: null, larkChats: ["oc_duty"] });
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  await revokeToolToken(token); drop(); vi.unstubAllEnvs(); setLarkClient(null);
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});

const ctx = async () => (await toolContextForToken(app, token))!;
const request = async (extra: Record<string, unknown> = {}) => callTool(await ctx(), "request_command_approval", {
  command: name, args, cwd, reply_to: "om_topic", in_thread: true, approvers: ["小王", "小林", "本人"], mentions: ["小王"],
  title: "改员工号审核状态", summary: "员工号 42 的审核没通过，按申请改回待审核", ...extra });
async function gate(argv = args, dir = cwd, extra = {}) {
  const r = await server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + token },
    payload: { command: name, args: argv, cwd: dir, credentialExecution: true, ...extra } });
  return { status: r.statusCode, ...r.json() };
}
const preAsk = async () => (await listAsks(app, {})).find((a) => a.handler === "command-gate" && a.question.includes("改员工号审核状态"))!;
const ownerCard = async () => {
  await vi.waitFor(async () => expect((await listAsks(app, { userId: "owner", status: "pending" })).find((a) => a.handler === "command-gate" && !a.question.includes("改员工号审核状态"))).toBeTruthy());
  return (await listAsks(app, { userId: "owner", status: "pending" })).find((a) => a.handler === "command-gate" && !a.question.includes("改员工号审核状态"))!;
};
async function hold(user: string) {
  mkdirSync(join(accountHome(app, user), ".sample"), { recursive: true });
  writeFileSync(join(accountHome(app, user), ".sample", "fixture-account"), "sample-" + user);
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", user, kind, JSON.stringify({ scope: "self" }));
}

it("群里只有名单上的人能批，成员只能在当前群发卡，同一话题按发起人核销", async () => {
  const sent = await request();
  expect(sent.isError, sent.text).toBeFalsy();
  expect(sent.text).toContain("小王 批准后执行时还要");
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ kind: "reply", to: "om_topic" });
  const text = JSON.stringify(posted[0].card);
  expect(text).toContain("改员工号审核状态");
  expect(text).toContain("员工号 42 的审核没通过");
  expect(text).toContain("sample-save save --id 42");
  expect(text).toContain("<at id=ou_wang>");
  expect(text).not.toContain("<at id=ou_lin>");
  const inter = (await one<{ allowed: string; chat_id: string; purpose: string }>(app.db, "select allowed, chat_id, purpose from card_interactions where message_id = 'om_card1'"))!;
  expect(inter).toMatchObject({ chat_id: "oc_duty", purpose: "command-gate" });
  expect(JSON.parse(inter.allowed).sort()).toEqual(["ou_lin", "ou_owner", "ou_wang"]);
  // Someone not on the card cannot answer it, even with the ask's id in hand.
  await expect(decideCommandCard(app, { askId: (await preAsk()).id }, true, "xiaozhao")).rejects.toThrow("只有卡片上列出的审批人");
  await expect(answerAsk(app, (await preAsk()).id, { approved: true, by: "lark:ou_stranger" })).rejects.toThrow("只有卡片上列出的审批人");
  expect((await getAsk(app, (await preAsk()).id)).status).toBe("pending");
  // The same call again while it waits: no second card.
  expect((await request()).text).toContain("已经有审批卡片在等");
  expect(posted).toHaveLength(1);

  const group = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_duty#omt_topic", settings: { group: true } });
  const direct = await createThread(app, { userId: "xiaowang", spaceId: "personal-xiaowang", channel: "lark", key: "oc_direct", settings: { group: false } });
  const tool = "request_command_approval";
  const member = async (userId: string, conversationId = group.id) => {
    const spaceId = "personal-" + userId;
    const turn = await createRun(app, { userId, spaceId, kind: "ask", title: "处理申请", input: { conversationId, userId } });
    return { app, actor: "agent" as const, role: "assistant", userId, runId: turn.id, spaceId, spaces: [spaceId],
      tools: new Set([tool, "lark_send", "lark_card", "lark_react"]), larkChats: ["oc_duty", "oc_other", "oc_direct"] };
  };
  const wang = await member("xiaowang"), lin = await member("xiaolin"), dm = await member("xiaowang", direct.id);
  const card = { command: name, args, cwd, approvers: ["xiaowang"], title: "项目 A", summary: "保存设置" };
  expect(await contextToolNames(wang)).toEqual(new Set([tool, "lark_react"]));
  expect(await contextToolNames(dm)).not.toContain(tool);
  expect(await contextToolNames(dm)).not.toContain("lark_react");
  expect((await callTool(wang, "lark_react", { message_id: "om_topic" })).text).toBe("已加表情");
  expect((await callTool(wang, "lark_react", { message_id: "om_elsewhere" })).isError).toBe(true);
  expect((await callTool(dm, "lark_react", { message_id: "om_topic" })).isError).toBe(true);
  expect((await callTool({ ...wang, larkDraft: true }, "lark_react", { message_id: "om_topic" })).text).toContain("不加表情");
  const blocked: [typeof wang & { larkDraft?: boolean }, Record<string, string>][] = [
    [dm, { chat_id: "oc_direct" }], [wang, { chat_id: "oc_other" }], [wang, { reply_to: "om_elsewhere" }],
    [{ ...wang, larkDraft: true }, { chat_id: "oc_duty" }], [{ ...wang, larkChats: [] }, { chat_id: "oc_duty" }],
  ];
  for (const [who, target] of blocked) expect((await callTool(who, tool, { ...card, ...target })).isError).toBe(true);
  expect(posted).toHaveLength(1);
  expect((await callTool(wang, tool, { ...card, reply_to: "om_topic", in_thread: true })).isError).toBe(false);
  expect((await callTool(wang, tool, card)).text).toContain("已经有审批卡片在等");
  expect((await callTool(lin, tool, { ...card, chat_id: "oc_duty", approvers: ["xiaolin"] })).isError).toBe(false);
  expect(posted.slice(1)).toMatchObject([{ kind: "reply", to: "om_topic" }, { kind: "create", to: "oc_duty" }]);
  const [a] = await listAsks(app, { runId: wang.runId }), [b] = await listAsks(app, { runId: lin.runId });
  await expect(decideCommandCard(app, { askId: a.id }, true, lin.userId)).rejects.toThrow(/只有卡片上/);
  await decideCommandCard(app, { askId: a.id }, true, wang.userId);
  await decideCommandCard(app, { askId: b.id }, false, lin.userId);
  const op = { command: name, args, cwd };
  expect(await commandGate(app, wang, op)).toMatchObject({ decision: "allow" });
  expect(await commandGate(app, lin, op)).toMatchObject({ decision: "deny" });
});

it("审批人名单不对时报错：不是 omem 成员、没关联飞书、@ 的人不在名单里", async () => {
  expect((await request({ approvers: ["老张"] })).text).toContain("不是 omem 的成员");
  expect((await request({ approvers: ["小赵"] })).text).toContain("没有关联飞书");
  expect((await request({ approvers: ["小王"], mentions: ["小林"] })).text).toContain("不在审批人里");
  expect(posted).toHaveLength(0);
});

it("消息和业务卡分开授权，不能私发、跨群、加急或改别人的卡", async () => {
  const group = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_duty", settings: { group: true } });
  const member = async (userId: string) => {
    const spaceId = "personal-" + userId;
    const turn = await createRun(app, { userId, spaceId, kind: "ask", title: "说明进度", input: { conversationId: group.id, userId } });
    return { app, actor: "agent" as const, role: "assistant", userId, runId: turn.id, spaceId, spaces: [spaceId],
      tools: new Set(["lark_send", "lark_card"]), larkChats: ["oc_duty", "oc_other"] };
  };
  const wang = await member("xiaowang"), lin = await member("xiaolin");
  const give = (user: string, cap: string) => run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow',?,'owner')", user, cap, new Date().toISOString());
  await give(wang.userId, "lark.send");
  expect(await contextToolNames(wang)).toEqual(new Set(["lark_send"]));
  for (const target of [{ user_id: "ou_wang" }, { chat_id: "oc_other" }, { reply_to: "om_elsewhere" }, { urgent: ["xiaolin"] }])
    expect((await callTool(wang, "lark_send", { ...target, text: "收到" })).isError).toBe(true);
  expect((await callTool(wang, "lark_send", { chat_id: "oc_duty", text: "收到" })).isError).toBe(false);
  await give(wang.userId, "lark.card");
  await give(lin.userId, "lark.card");
  const card = { chat_id: "oc_duty", title: "核对", blocks: [{ markdown: "第一版" }] };
  expect((await callTool(wang, "lark_card", card)).isError).toBe(false);
  const edit = { ...card, message_id: "om_card2", title: "修改版" };
  expect((await callTool(lin, "lark_card", edit)).isError).toBe(true);
  expect((await callTool(wang, "lark_card", { ...edit, message_id: "om_card1" })).isError).toBe(true);
  expect((await callTool(wang, "lark_card", edit)).isError).toBe(false);
  expect(posted).toHaveLength(2);
  expect(patched).toHaveLength(1);
  await run(app.db, "update member_capability_overrides set revoked=1 where user_id=?", wang.userId);
  expect((await callTool(wang, "lark_card", edit)).isError).toBe(true);
});

it("主助手代访客在原群送审，只有批准后单独唤醒的那轮能用这张卡", async () => {
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_duty#omt_topic", settings: { group: true } });
  const turn = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "群友提问", input: { conversationId: thread.id } });
  const guest = { ...await ctx(), role: "assistant", commandHomeUser: null, runId: turn.id, larkChats: ["oc_duty", "oc_other"] };
  const card = { command: name, args, cwd, reply_to: "om_topic", approvers: ["xiaowang"], title: "改员工号审核状态", summary: "按申请恢复" };
  const send = (extra = {}, overrides = {}) => callTool({ ...guest, ...overrides }, "request_command_approval", { ...card, ...extra });
  expect((await send({ reply_to: "om_elsewhere" })).isError).toBe(true);
  await send({}, { shadow: { parentRunId: null } }); // 旁观只记模拟调用，不发卡。
  expect((await send({}, { role: "guest" })).isError).toBe(true);
  expect((await send({ command: "other" })).isError).toBe(true);
  const follow_up = { after_minutes: 1440, summary: "到期复核", commands: [{ command: name, args: ["remove", "42"], cwd }] };
  expect((await send({ follow_up: { ...follow_up, commands: [{ command: "other", args }] } })).isError).toBe(true);
  expect(posted).toHaveLength(0);
  for (const withFollow of [false, true]) {
    const sent = await send(withFollow ? { follow_up } : {});
    expect(sent.isError, sent.text).toBeFalsy();
    expect(JSON.stringify(posted.at(-1))).toContain("访客申请");
    const askId = (await preAsk()).id;
    const match = async (id: string) => latestPre(app, await chainOf(app, turn.id), "owner", { kind: "command", executable: name, argv: args, cwd }, false, id);
    expect(await match(turn.id)).toMatchObject({ id: askId });
    expect(await match(runId)).toBeUndefined();
    await expect(decideCommandCard(app, { askId }, true, "xiaolin")).rejects.toThrow();
    if (!withFollow) {
      await decideCommandCard(app, { askId }, false, "xiaowang");
      expect((await contextOf(app, askId)).retryRunId).toBeUndefined();
      continue;
    }
    await decideCommandCard(app, { askId }, true, "xiaowang", "approve-follow");
    const approved = await contextOf(app, askId);
    expect(approved.pre?.followUp?.approved).toBe(true);
    expect((await getRun(app, approved.retryRunId!)).input.commandApprovalTurn).toBe(true);
    expect(await match(turn.id)).toBeUndefined();
    expect(await match(runId)).toBeUndefined();
    expect(await match(approved.retryRunId!)).toMatchObject({ id: askId });
  }
});

it("不需要审批的命令不发卡片；规则不允许的报错", async () => {
  judge.mockReturnValue({ action: "allow" });
  expect((await request()).text).toContain("不需要审批");
  judge.mockReturnValue({ action: "deny", title: "不许改" });
  const denied = await request();
  expect(denied.isError).toBe(true);
  expect(denied.text).toContain("不允许执行 sample-save save --id 42");
  expect(posted).toHaveLength(0);
});

it("批准人就是这次运行的调用者（本人）：执行时不再发卡片，且只放行一次", async () => {
  await request();
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "owner");
  expect(JSON.stringify(patched.at(-1))).toContain("已批准");
  const first = await gate();
  expect(first, JSON.stringify(first)).toMatchObject({ decision: "allow" });
  expect(first.holder).toBeUndefined();
  expect(await listAsks(app, { userId: "owner", status: "pending" })).toEqual([]);
  await vi.waitFor(() => expect(JSON.stringify(patched.at(-1))).toContain("已放行"));
  expect(await all(app.db, "select 1 from audit_events where action = 'command.allow'")).toHaveLength(1);
  // Once: the next identical call goes to the usual card.
  const second = gate();
  await answerAsk(app, (await ownerCard()).id, { approved: false, by: "owner" });
  expect(await second).toMatchObject({ decision: "deny" });
});

it.skipIf(!linuxSandbox)("后台规则的本次和到期命令都用批准成员的登录执行，不再找本人", async () => {
  await hold("xiaowang");
  describeCall.mockImplementation(call => ({ op: "save", effect: "write", lendable: call.approvedBy === "xiaowang" }));
  const input = { spec: "assistant", rule: { id: "rule-demo", name: "值班处理" }, lark: { chats: ["oc_duty"] } };
  await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), runId);
  const switchRun = async (runId: string) => {
    await revokeToolToken(token);
    token = issueToolToken({ actor: "agent", userId: "owner", commandHomeUser: "owner", runId, spaceId: "personal", spaces: null, tools: null, larkChats: ["oc_duty"] });
  };
  const undo = ["remove", "--id", "42"];
  const sent = await request({ follow_up: { after_minutes: 1440, summary: "复核到期后移除", commands: [{ command: name, args: undo, cwd }] } });
  expect(sent.text).toContain("小王 批准后用他自己的登录执行");
  const askId = (await preAsk()).id;
  await decideCommandCard(app, { askId }, true, "xiaowang", "approve-follow");
  expect(JSON.stringify(patched.at(-1))).toContain("等待执行");
  expect(describeCall.mock.calls.every(([call]) => !call.approvedBy)).toBe(true);
  await switchRun((await contextOf(app, askId)).retryRunId!);
  const ran = await gate(args, cwd, { approvedBy: "xiaolin", preApproval: { approvedBy: "xiaolin" } });
  expect(ran.preApproval).toBeUndefined();
  expect(describeCall.mock.calls.filter(([call]) => call.approvedBy)).toEqual([
    [expect.objectContaining({ approvedBy: "xiaowang", member: "owner", argv: args, cwd })],
  ]);
  expect(ran.execution?.code, JSON.stringify(ran)).toBe(0);
  expect(JSON.parse(Buffer.from(ran.execution.stdout, "base64").toString()).login).toBe("sample-xiaowang");
  expect(ran.notice).toContain("按 小王 在群里的批准，用 小王 的登录执行");
  expect(await listAsks(app, { userId: "owner", status: "pending" })).toEqual([]);
  const audited = await all<{ detail: string }>(app.db, "select detail from audit_events where action = 'credentials.command'");
  expect(audited).toHaveLength(1);
  expect(JSON.parse(audited[0].detail)).toMatchObject({ holder: "xiaowang", reason: "按 小王 在群里的批准，用 小王 的登录执行" });
  expect(judge.mock.calls.some(([call]) => call.member === "xiaowang")).toBe(true);
  await vi.waitFor(() => expect(JSON.stringify(patched.at(-1))).toContain("用小王的登录执行成功"));
  const planned = await callTool(await ctx(), "wake", { after: "24h", approval_id: askId, note: "复核后移除" });
  expect(planned.text).toContain("已绑定后续审批");
  const follow = (await contextOf(app, askId)).pre!.followUp!;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(follow.at!));
    const timer = await getRun(app, follow.wakeId!);
    const due = await __testHandlers.get("wake")!({ app, run: timer } as never) as { runId: string };
    await switchRun(due.runId);
    const removed = await gate(undo);
    expect(removed.execution?.code, JSON.stringify(removed)).toBe(0);
    expect(JSON.parse(Buffer.from(removed.execution.stdout, "base64").toString())).toMatchObject({ args: undo, login: "sample-xiaowang" });
    expect(preCommands(await contextOf(app, askId)).map(p => p.outcome)).toEqual(["用小王的登录执行成功", "用小王的登录执行成功"]);
    expect(posted).toHaveLength(1);
    const again = gate(undo);
    await answerAsk(app, (await ownerCard()).id, { approved: false, by: "owner" });
    expect(await again).toMatchObject({ decision: "deny" });
    expect(describeCall.mock.calls.filter(([call]) => call.approvedBy)).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

it.skipIf(!linuxSandbox)("批准后插件仍禁止借用、命令报错或退出码为零但权限不足，群卡逐条写明失败且不泄露输出", async () => {
  await hold("xiaowang");
  describeCall.mockImplementation(call => ({ op: "save", effect: "write", lendable: !call.argv.includes("44") }));
  const commands = ["44", "45", "46", "47"].map(id => ({ command: name, args: ["save", "--id", id] }));
  await setRequest({ commands });
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "xiaowang");
  const refused = await gate(commands[0].args);
  expect(refused.decision).toBe("deny");
  expect(refused.message).toContain("插件不允许用批准人的登录");
  expect(await all(app.db, "select 1 from audit_events where action = 'credentials.command'")).toHaveLength(0);
  expect((await gate(commands[1].args)).execution.code).toBe(7);
  expect((await gate(commands[2].args)).execution.code).toBe(0);
  expect((await gate(commands[3].args)).execution.code).toBe(0);
  await vi.waitFor(() => expect(JSON.stringify(patched.at(-1))).toContain("第 4 条：用小王的登录执行成功"));
  const card = JSON.stringify(patched.at(-1));
  expect(card).toContain("第 1 条：执行失败，插件不允许用批准人的登录");
  expect(card).toContain("第 2 条：执行失败，退出码 7");
  expect(card).toContain("第 3 条：执行失败，没有这个资源的权限");
  expect(card).not.toMatch(/private|已放行|等待执行/);
  expect(patched.at(-1).header.template).toBe("red");
  const failures = await all<{detail: string}>(app.db, "select detail from audit_events where action = 'command.failed'");
  expect(new Set(failures.map(x => JSON.parse(x.detail).argsHash)).size).toBe(3);
  const retry = gate(commands[0].args);
  await answerAsk(app, (await ownerCard()).id, { approved: false, by: "owner" });
  expect(await retry).toMatchObject({ decision: "deny" });
});

it("批准人是别的成员但他没有可用的登录：照旧给本人发卡片，卡片上说他已经在群里批准了", async () => {
  await request();
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "xiaolin");
  const pending = gate();
  const card = await ownerCard();
  expect(card.question).toContain("小林 已在群里批准了这条命令");
  expect(card.question).toContain("没有可用的示例账号登录");
  await answerAsk(app, card.id, { approved: true, by: "owner" });
  expect(await pending).toMatchObject({ decision: "allow" });
  await vi.waitFor(() => expect(JSON.stringify(patched.find((c) => JSON.stringify(c).includes("再批一次")))).toContain("再批一次"));
});

it("群里拒绝了：命令被拒，带上拒绝人和理由", async () => {
  await request();
  await answerAsk(app, (await preAsk()).id, { approved: false, by: "xiaowang", text: "这个号还在申诉" });
  const r = await gate();
  expect(r.decision).toBe("deny");
  expect(r.message).toContain("小王 在群里拒绝了这条命令，理由：这个号还在申诉");
});

it("参数或目录不一样的命令不用这次批准", async () => {
  await request();
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "owner");
  for (const [argv, dir] of [[["save", "--id", "43"], cwd], [args, join(cwd, "other")]] as const) {
    const pending = gate([...argv], dir);
    await answerAsk(app, (await ownerCard()).id, { approved: false, by: "owner" });
    expect(await pending).toMatchObject({ decision: "deny" });
  }
  // The approved call itself is still there.
  expect(await gate()).toMatchObject({ decision: "allow" });
});

it("规则改成不允许后，批准过的也不执行；插件对批准人判了不允许也不执行", async () => {
  await request();
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "owner");
  app.config.security.operationRules = [operationRuleSchema.parse({ id: "no-save", enabled: true, revision: 1, title: "不许改员工号", action: "deny", match: { kind: "command", executable: name } })];
  const r = await gate();
  expect(r.decision).toBe("deny");
  expect(r.message).toContain("不许改员工号");
  app.config.security.operationRules = [];
  if (!linuxSandbox) return;
  await hold("xiaowang");
  judge.mockImplementation((call) => call.member === "xiaowang" ? { action: "deny", title: "小王不能改" } : { action: "approve", approver: "caller", reason: "写动词 save" });
  await request({ args: ["save", "--id", "44"] });
  const other = (await listAsks(app, { status: "pending" })).find((a) => a.handler === "command-gate" && a.question.includes("--id 44"))!;
  await decideCommandCard(app, { askId: other.id }, true, "xiaowang");
  const refused = await gate(["save", "--id", "44"]);
  expect(refused.decision).toBe("deny");
  expect(refused.message).toContain("不允许用小王的登录执行");
  await vi.waitFor(() => expect(JSON.stringify(patched.at(-1))).toContain("未执行，批准人的命令规则不允许"));
});

const body = (status: number) => ["rpc-call", "employee.svc", "SaveEmployee", "--body", JSON.stringify({ UserID: 7, EmployeeUserID: 42, AppId: 1, Status: status })];
const setRequest = async (extra: Record<string, unknown> = {}) => callTool(await ctx(), "request_command_approval", {
  commands: [{ command: name, args: body(1) }, { command: name, args: body(2) }], reply_to: "om_topic", in_thread: true,
  approvers: ["小王", "小林"], mentions: ["小王"], title: "改员工号审核状态", summary: "员工号 42 先置 1 再置 2", ...extra });

it.skipIf(!linuxSandbox)("一张卡片列一件事的两条写命令：一次批准，两条都用批准人的登录各执行一次，脚本从哪个目录执行都行", async () => {
  await hold("xiaowang");
  const sent = await setRequest();
  expect(sent.isError, sent.text).toBeFalsy();
  expect(sent.text).toContain("列了 2 条命令");
  expect(posted).toHaveLength(1);
  const text = JSON.stringify(posted[0].card);
  expect(text).toContain("批准这 2 条");
  expect(text).toContain("SaveEmployee");
  expect(text).toContain("不限");
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "xiaowang");
  // A script started by the agent runs them from its own directory.
  for (const [status, dir] of [[1, cwd], [2, join(cwd, "script-dir")]] as const) {
    const ran = await gate(body(status), dir);
    expect(ran.execution?.code, JSON.stringify(ran)).toBe(0);
    const out = JSON.parse(Buffer.from(ran.execution.stdout, "base64").toString());
    expect(out.login).toBe("sample-xiaowang");
    expect(out.args).toEqual(body(status));
  }
  expect(await listAsks(app, { userId: "owner", status: "pending" })).toEqual([]);
  expect(await all(app.db, "select 1 from audit_events where action = 'credentials.command'")).toHaveLength(2);
  await vi.waitFor(() => expect(JSON.stringify(patched.at(-1))).toContain("第 2 条：用小王的登录执行成功"));
  // Each listed call ran once: the same call again, or one the card did not list, needs a new approval.
  for (const argv of [body(1), body(3)]) {
    const again = gate(argv);
    await answerAsk(app, (await ownerCard()).id, { approved: false, by: "owner" });
    expect(await again).toMatchObject({ decision: "deny" });
  }
});

it("一张卡片的几条命令在批准人没有登录时，每条照旧给本人发卡片；没列上的命令不算", async () => {
  await setRequest();
  await decideCommandCard(app, { askId: (await preAsk()).id }, true, "xiaolin");
  const unlisted = gate(body(3));
  const plain = await ownerCard();
  expect(plain.question).not.toContain("已在群里批准");
  await answerAsk(app, plain.id, { approved: false, by: "owner" });
  expect(await unlisted).toMatchObject({ decision: "deny" });
  for (const status of [1, 2]) {
    const pending = gate(body(status));
    const card = await ownerCard();
    expect(card.question).toContain("小林 已在群里批准了这条命令");
    await answerAsk(app, card.id, { approved: true, by: "owner" });
    expect(await pending).toMatchObject({ decision: "allow" });
  }
});

it("列上的命令里不用审批的不上卡片，都不用审批就不发；有一条规则不允许就整张不发", async () => {
  judge.mockImplementation((call) => call.argv.includes("GetEmployee") ? { action: "allow" } : call.argv.includes("Forbidden") ? { action: "deny", title: "不许删" } : { action: "approve", approver: "caller", reason: "写动词 save" });
  const read = { command: name, args: ["rpc-call", "employee.svc", "GetEmployee", "--id", "42"] };
  expect((await setRequest({ commands: [read] })).text).toContain("没有发卡片");
  expect(posted).toHaveLength(0);
  const denied = await setRequest({ commands: [{ command: name, args: body(1) }, { command: name, args: ["rpc-call", "employee.svc", "Forbidden"] }] });
  expect(denied.isError).toBe(true);
  expect(denied.text).toContain("不许删");
  expect(posted).toHaveLength(0);
  const mixed = await setRequest({ commands: [read, { command: name, args: body(1) }] });
  expect(mixed.text).toContain("列了 1 条命令");
  expect(mixed.text).toContain("不需要审批，没有列上卡片");
  expect(JSON.stringify(posted[0].card)).not.toContain("GetEmployee");
  expect((await setRequest({ command: name, args: body(1) })).text).toContain("二选一");
});

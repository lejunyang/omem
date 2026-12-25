import { seqMap } from "../../../../../../src/core/seq.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../../helpers.ts";
import { all, run } from "../../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../../src/core/users.ts";
import { answerAsk, getAsk, listAsks } from "../../../../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../../../../src/kernel/agent/run/runs.ts";
import { commandGate, expireCommandAsks, requestCommandApproval } from "../../../../../../src/kernel/agent/commands/command-gate.ts";
import { commandApprovals } from "../../../../../../src/kernel/agent/commands/channel-points.ts";
import type { GateContext } from "../../../../../../src/kernel/agent/command-gate/requests.ts";
import { syncModules } from "../../../../../../src/kernel/modules/host.ts";
import { handleCardAction } from "../../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { buildCard, setLarkBotClient, setLarkClient } from "../../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { commandCard } from "../../../../../../src/adapters/channels/lark/cards/renderers/command-cards.ts";

/**
 * Command approval cards after their drawing and sending moved to Feishu (hooks/command-cards.ts): the faces, the
 * targets, the recorded interactions and the replies to clicks equal what the code before the move produced
 * (fixtures/*.json, generated on 2af782d69 with CAPTURE_COMMAND_CARDS=1 and commandCard from command-gate.ts).
 */
const capture = !!process.env.CAPTURE_COMMAND_CARDS;
const dir = new URL("./fixtures/", import.meta.url);
function same(name: string, actual: unknown) {
  const file = new URL(name + ".json", dir);
  const value = JSON.parse(JSON.stringify(actual));
  if (capture) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
    return;
  }
  expect(value).toEqual(JSON.parse(readFileSync(file, "utf8")));
}

let app: Awaited<ReturnType<typeof testApp>>;
let sent: { params?: unknown; to?: string; data: { receive_id?: string; msg_type?: string; content: unknown } }[];
let patched: { message_id: string; content: unknown }[];
const ids = new Map<string, string>();
/** Run, ask and interaction ids are random: each becomes a stable name in the order it shows up. */
function stable(value: unknown, extra: string[] = []) {
  let text = JSON.stringify(value);
  for (const id of extra) if (id && !ids.has(id)) ids.set(id, `<id${ids.size + 1}>`);
  for (const [id, name] of ids) text = text.split(id).join(name);
  return JSON.parse(text);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T11:00:00Z"));
  ids.clear();
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await createUser(app, { id: "xiaowang", name: "小王" });
  await linkIdentity(app, "xiaowang", "lark", "ou_wang");
  await createUser(app, { id: "xiaolin", name: "小林" });
  await linkIdentity(app, "xiaolin", "lark", "ou_lin");
  sent = []; patched = [];
  const create = async (a: { params?: unknown; data: { receive_id: string; msg_type: string; content: string } }) => {
    sent.push({ params: a.params, data: { receive_id: a.data.receive_id, msg_type: a.data.msg_type, content: JSON.parse(a.data.content) } });
    return { code: 0, data: { message_id: `om_card${sent.length}` } };
  };
  const reply = async (a: { path: { message_id: string }; data: { msg_type: string; content: string } }) => {
    sent.push({ to: a.path.message_id, data: { msg_type: a.data.msg_type, content: JSON.parse(a.data.content) } });
    return { code: 0, data: { message_id: `om_card${sent.length}` } };
  };
  const patch = async (a: { path: { message_id: string }; data: { content: string } }) => (patched.push({ message_id: a.path.message_id, content: JSON.parse(a.data.content) }), { code: 0 });
  setLarkClient({ im: { message: { create, reply, patch } } } as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); setLarkClient(null); syncModules({}); app.db.close(); });

const names: Record<string, string> = { ou_owner: "本人", ou_wang: "小王", ou_lin: "小林" };
const click = (messageId: string, action: string, who: string) =>
  handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: messageId }, action: { value: { action } } }, async (id) => names[id] ?? id);
const interactions = async () => (await all<{ id: string; message_id: string; chat_id: string | null; purpose: string; allowed: string; payload: string; bot: string; status: string }>(app.db,
  "select id, message_id, chat_id, purpose, allowed, payload, bot, status from card_interactions order by created_at, rowid"))
  .map((r) => ({ ...r, allowed: JSON.parse(r.allowed), payload: JSON.parse(r.payload) }));
const askView = async (id: string) => {
  const a = await getAsk(app, id);
  return { userId: a.userId, kind: a.kind, question: a.question, options: a.options, status: a.status, approved: a.approved, answeredBy: a.answeredBy };
};

async function agentRun(title = "示例任务") {
  const id = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title, input: { rule: { name: "值班规则" } } })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  return id;
}
function rule(approver: string) {
  app.config.security.operationRules = [{ id: "deploy", revision: 1, enabled: true, title: "发布前要批准", action: "approve",
    match: { kind: "command", executable: "acmectl" }, approval: { approver, waitSeconds: 1 } }];
}
const ctxFor = (runId: string, userId = "owner") => ({ app, runId, userId, commandHomeUser: userId, actor: "agent" as const, commandTurn: "turn-1", spaces: [], tools: null, spaceId: "personal" });
async function held(runId: string, userId = "owner") {
  const decision = await commandGate(app, ctxFor(runId, userId), { command: "acmectl", args: ["deploy", "--env", "test"], cwd: "/srv/project-a", reason: "上线示例改动" });
  expect(decision.decision).toBe("pending");
  await vi.waitFor(async () => expect(await interactions()).toHaveLength(1));
  return decision.askId!;
}

it("本人审批：私聊发给本人，回执、网页之外的人点了、批准后改卡都和迁移前一样", async () => {
  rule("owner");
  const runId = await agentRun();
  const askId = await held(runId);
  const [row] = await interactions();
  same("owner-sent", stable({ sent, row: { ...row, id: undefined }, ask: await askView(askId) }, [runId, askId, row.id]));
  const denied = await click(row.message_id, "approve", "ou_lin");
  expect((await getAsk(app, askId)).status).toBe("pending");
  const reply = await click(row.message_id, "always", "ou_owner");
  same("owner-decided", stable({ denied, reply, patched, ask: await askView(askId), row: (await interactions())[0].status }));
});

it("指定成员审批：发给他，本人也能点，别人点了不变，拒绝后的卡", async () => {
  rule("user:xiaowang");
  const runId = await agentRun();
  const askId = await held(runId);
  const [row] = await interactions();
  same("member-sent", stable({ sent, row: { ...row, id: undefined }, ask: await askView(askId) }, [runId, askId, row.id]));
  const denied = await click(row.message_id, "approve", "ou_lin");
  expect((await getAsk(app, askId)).status).toBe("pending");
  const reply = await click(row.message_id, "decline", "ou_wang");
  same("member-decided", stable({ denied, reply, patched, ask: await askView(askId) }));
});

it("调用者审批：只有调用的成员能点，本人点了不变，过期后改成过期卡", async () => {
  rule("caller");
  const runId = await agentRun();
  const askId = await held(runId, "xiaowang");
  const [row] = await interactions();
  same("caller-sent", stable({ sent, row: { ...row, id: undefined }, ask: await askView(askId) }, [runId, askId, row.id]));
  const denied = await click(row.message_id, "approve", "ou_owner");
  expect((await getAsk(app, askId)).status).toBe("pending");
  await run(app.db, "update asks set context=json_set(context,'$.expiresAt',?) where id=?", "2026-12-13T10:00:00.000Z", askId);
  expect(await expireCommandAsks(app)).toBe(1);
  same("caller-expired", stable({ denied, patched, ask: await askView(askId) }));
});

it("网页上批准：同一张卡改成已批准", async () => {
  rule("owner");
  const runId = await agentRun();
  const askId = await held(runId);
  await answerAsk(app, askId, { by: "owner", approved: true, choice: 0 });
  await vi.waitFor(() => expect(patched).toHaveLength(1));
  same("web-approved", stable({ patched, ask: await askView(askId), row: (await interactions())[0].status }, [runId, askId]));
});

it.each([[null, "open_id", "ou_wang"], ["helper", "user_id", "u_wang"]] as const)(
  "访客命令审批用发卡机器人 %s 的 %s 核对群成员，只列出群内有登录的人", async (bot, type, memberId) => {
    await run(app.db, "insert into lark_people(bot_open_id,user_id,name,updated_at) values(?,?,?,?)", "ou_wang", "u_wang", "小王", new Date().toISOString());
    await run(app.db, "insert into lark_people(bot_open_id,user_id,name,updated_at) values(?,?,?,?)", "ou_lin", "u_lin", "小林", new Date().toISOString());
    const get = vi.fn().mockResolvedValueOnce({ data: { items: [{ member_id: "ou_other" }], has_more: true, page_token: "next" } })
      .mockResolvedValueOnce({ data: { items: [{ member_id: memberId }], has_more: false } });
    setLarkBotClient(bot ?? "main", { im: { chatMembers: { get } } });
    try {
      expect(await commandApprovals()!.guestApprovers(app, "oc_duty", bot, ["xiaowang", "xiaolin"])).toEqual([
        { userId: "xiaowang", name: "小王", lark: memberId, larkIds: ["ou_wang", "u_wang"] },
      ]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenLastCalledWith({ path: { chat_id: "oc_duty" }, params: { member_id_type: type, page_size: 100, page_token: "next" } });
    } finally { setLarkBotClient(bot ?? "main", null); }
  });

it("业务群里的预先审批卡：发到群里、@ 审批人、只有卡上的人能点", async () => {
  rule("owner");
  const runId = await agentRun();
  const ctx = { ...ctxFor(runId), larkChats: ["oc_duty"] };
  const reply = await requestCommandApproval(ctx as never, { calls: [{ command: "acmectl", args: ["deploy", "--env", "test"], cwd: "/srv/project-a" }, { command: "acmectl", args: ["restart"] }],
    chatId: "oc_duty", target: { chatId: "oc_duty" }, approvers: ["小王", "本人"], title: "示例商城发布", summary: "发布退款改造的示例版本" });
  const [row] = await interactions();
  const askId = (row.payload as { askId: string }).askId;
  same("pre-sent", stable({ reply, sent, row: { ...row, id: undefined }, ask: await askView(askId) }, [runId, askId, row.id]));
  const denied = await click(row.message_id, "approve", "ou_lin");
  expect((await getAsk(app, askId)).status).toBe("pending");
  const approved = await click(row.message_id, "approve", "ou_wang");
  same("pre-decided", stable({ denied, approved, patched, ask: await askView(askId) }));
});

it("预先审批卡发不出去：取消提问并报同样的错", async () => {
  rule("owner");
  const runId = await agentRun();
  setLarkClient({ im: { message: { create: async () => { throw new Error("网络断开"); } } } } as never);
  const error = await requestCommandApproval({ ...ctxFor(runId), larkChats: ["oc_duty"] } as never, { calls: [{ command: "acmectl", args: ["restart"] }],
    chatId: "oc_duty", target: { chatId: "oc_duty" }, approvers: ["小王"], title: "示例", summary: "示例" }).catch((e: Error) => e.message);
  same("pre-failed", { error, asks: (await listAsks(app, {})).map((a) => ({ status: a.status, result: a.result })) });
});

/** Card faces for the branches the flows above do not reach, drawn from the same context. */
const base: GateContext = { handler: "command-gate", key: "k", chain: "c", command: "acmectl", args: ["deploy"], shown: ["deploy", "--env", "test"], cwd: "/srv/project-a", rule: 0, reuse: "once",
  expireHours: 24, note: "会改线上配置", reason: "上线示例改动", approverName: "本人", approverWhy: "规则指定的审批人", lark: { id: "ou_owner", idType: "open_id" }, ownerLark: "ou_owner",
  expiresAt: "2026-12-14T11:00:00.000Z", member: "owner", kind: "command", ruleId: "deploy", revision: 1, runKey: "r", ownerChoices: true };
const faces: Record<string, GateContext> = {
  plain: base,
  judged: { ...base, judge: "fixture", judgeReason: "写动词 save", keyed: true, remember: { setting: "interfaceWhitelist", value: "sample.Update" }, rememberChoice: 2, ownerChoices: false },
  operation: { ...base, effectChoices: "judge", operation: { op: "orders.update", label: "改订单", effect: "unknown", why: "", plugin: "fixture", declared: "unknown", source: "plugin" } as never },
  guest: { ...base, ruleId: "guest/fixture/acmectl", effectChoices: "guest", runChoice: true, ownerChoices: false, reason: "替群里的同事 小林 运行，用的是你的登录" },
  ownerLend: { ...base, effectChoices: "owner-lend", ownerLend: "批准后用你的登录执行这一次", ownerChoices: false },
  browser: { ...base, kind: "http", command: "POST example.test/api/orders", args: [], shown: undefined, cwd: "https://example.test/orders", fieldSummary: "body.amount",
    browser: { browserId: "b", method: "POST", host: "example.test", path: "/api/orders", rule: "未配置放行规则", requestKey: "rk", rulesVersion: "v", allowRule: { id: "x", revision: 1, enabled: true, action: "allow", match: { kind: "http", host: "example.test" } } } },
  hashed: { ...base, shown: undefined, argsHash: "0123456789abcdef0123", ownerChoices: false },
  lend: { ...base, lendChoice: true, ownerChoices: false, kind: "http", command: "POST example.test/api", args: [], shown: undefined },
  preApproved: { ...base, preApproved: "小王 已在群里批准了这条命令；这条命令按规则要 本人 批准，所以还要再批一次", ownerChoices: false },
  pre: { ...base, pre: { approvers: [{ userId: "xiaowang", name: "小王", lark: "ou_wang", larkIds: ["ou_wang"] }, { userId: "owner", name: "本人", lark: "ou_owner", larkIds: ["ou_owner"] }],
    title: "示例商城发布", summary: "发布退款改造的示例版本", chatId: "oc_duty", bot: null,
    commands: [{ command: "acmectl", shown: ["deploy"], argsHash: "h1", cwd: "/srv/project-a", judgeReason: "写动词 deploy", outcome: "已放行，用小王的身份执行" }, { command: "acmectl", shown: ["restart"], argsHash: "h2", cwd: null }] } },
  preOld: { ...base, pre: { approvers: [{ userId: "xiaowang", name: "小王", lark: "ou_wang", larkIds: ["ou_wang"] }], title: "旧卡", summary: "旧卡只有一条命令", chatId: "oc_duty", bot: null } },
};
const states = [undefined, { kind: "approved" as const, by: "小王", text: "看过了" }, { kind: "declined" as const, by: "本人", text: "先别发" }, { kind: "expired" as const }];

it("各种命令审批卡的卡面（待批、已批、已拒、过期）逐字段等于迁移前", async () => {
  const runId = await agentRun("示例商城 · 退款改造");
  const out: Record<string, unknown[]> = {};
  for (const [name, c] of Object.entries(faces)) for (const withRun of [runId, null])
    out[`${name}${withRun ? "" : "-norun"}`] = await seqMap(states, async (s) => buildCard(await commandCard(app, c, withRun, s) as never));
  same("faces", stable(out, [runId]));
});

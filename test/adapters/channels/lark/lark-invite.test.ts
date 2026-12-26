import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { resetLarkAuthForTests } from "../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { scopesFor } from "../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { inviteOwnBot, knownBots, resolveInvites } from "../../../../src/adapters/channels/lark/identity/lark-invite.ts";
import { rememberPerson } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { App } from "../../../../src/core/app.ts";
import { forgetChatBots } from "../../../../src/adapters/channels/lark/identity/forward-group.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const id = (c: string) => `ou_${c.repeat(32)}`;
const WANG = id("a");
const LI1 = id("b");
const LI2 = id("c");
const ZHAO = id("d");
const QIAN = id("e");

/** lark-cli's directory as the owner sees it (open_ids of lark-cli's app). */
const DIRECTORY = [
  { open_id: WANG, localized_name: "小王", enterprise_email: "wang@example.com", department: "研发" },
  { open_id: LI1, localized_name: "小李", enterprise_email: "li1@example.com", department: "研发-前端" },
  { open_id: LI2, localized_name: "小李", enterprise_email: "li2@example.com", department: "销售" },
  { open_id: ZHAO, localized_name: "小赵", enterprise_email: "zhao@example.com", department: "测试" },
  { open_id: QIAN, localized_name: "小钱", enterprise_email: "qian@example.com", department: "已离职" },
];
const CHATS: Record<string, { name: string; chat_mode: string }> = {
  oc_a: { name: "项目 A 讨论群", chat_mode: "group" },
  oc_b: { name: "项目 B 值班群", chat_mode: "topic" },
  oc_other: { name: "日报群", chat_mode: "group" },
  oc_p2p: { name: "", chat_mode: "p2p" },
};

/** Chats a member is in, by their own login (`is_in_chat` as them). */
let memberChats: string[] = [];
function fakeCli() {
  const calls: string[][] = [];
  const actors: (string | undefined)[] = [];
  setLarkCliForTests(async (args, _cwd, actor) => {
    calls.push(args);
    actors.push(actor);
    const flag = (f: string) => args[args.indexOf(f) + 1];
    if (args[0] === "api" && (args[2] ?? "").endsWith("/is_in_chat")) return { data: { is_in_chat: !!actor && memberChats.includes(args[2].split("/")[5]) } };
    if (args[0] === "im" && args[1] === "chats" && args[2] === "get") {
      const c = CHATS[flag("--chat-id")];
      if (!c) throw new Error("232011 operator not in chat");
      return { code: 0, data: c };
    }
    if (args[0] === "contact" && args[1] === "+search-user") {
      if (args.includes("--user-ids")) return { ok: true, data: { users: DIRECTORY.filter((u) => flag("--user-ids").split(",").includes(u.open_id)) } };
      const q = flag("--query");
      return { ok: true, data: { users: DIRECTORY.filter((u) => u.localized_name.includes(q) || u.enterprise_email === q) } };
    }
    if (args[0] === "im" && args[1] === "+chat-members-list") return { ok: true, data: { bots: flag("--chat-id") === "oc_other" ? [{ app_id: "cli_daily", name: "日报助手" }] : [] } };
    if (args[0] === "im" && args[1] === "chat.members" && args[2] === "create") {
      const ids = JSON.parse(flag("--data")).id_list as string[];
      return { code: 0, data: { invalid_id_list: ids.filter((x) => x === QIAN), not_existed_id_list: [], pending_approval_id_list: ids.filter((x) => x === ZHAO) } };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return { calls, actors, creates: () => calls.filter((c) => c[1] === "chat.members" && c[2] === "create"), createdAs: () => calls.flatMap((c, i) => (c[1] === "chat.members" && c[2] === "create" ? [actors[i]] : [])) };
}

async function setup() {
  const app = await testApp();
  app.config.approvals.waitSeconds = 0;
  testLarkConfig(app).appId = "cli_omem";
  await run(app.db, "insert into kv(key,value) values('lark_bot_name','omem 助手')");
  return app;
}

/** A turn of the assistant: answering the owner's own message, or not (a wake-up, a rule…). */
async function turn(app: App, opts: { ownerAsked: boolean }): Promise<ToolContext> {
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const messageIds = opts.ownerAsked ? [await addMessage(app, thread.id, "user", "把机器人拉进项目 A 讨论群", null, {})] : [];
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "拉人", input: { conversationId: thread.id, messageIds }, lane: "test-hold", notBefore: "2999-01-01T00:00:00Z" });
  return { ...(await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: null })))!, runId: r.id };
}

/** A turn in a Feishu group conversation (oc_a), asked by the owner or by a member. */
async function groupTurn(app: App, who: string): Promise<ToolContext> {
  const thread = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_a#omt_1", settings: { group: true }, userId: "owner" });
  const messageIds = [await addMessage(app, thread.id, "user", "拉一下", null, who === "owner" ? {} : { userId: who })];
  const r = await createRun(app, { kind: "ask", spaceId: "personal", title: "拉人", input: { conversationId: thread.id, messageIds, ...(who === "owner" ? {} : { userId: who }) }, userId: who, lane: "test-hold", notBefore: "2999-01-01T00:00:00Z" });
  return { ...(await toolContextForToken(app, issueToolToken({ runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: who, larkChats: who === "owner" ? null : ["oc_a"] })))!, runId: r.id };
}

/** omem's bot: in oc_a only; adds by its own open_ids. */
function fakeBot() {
  const adds: { chat: string; type: string; ids: string[] }[] = [];
  setLarkClient({ im: { chatMembers: { create: async ({ path, params, data }: any) => {
    if (path.chat_id !== "oc_a") return { code: 232011, msg: "operator not in chat" };
    adds.push({ chat: path.chat_id, type: params.member_id_type, ids: data.id_list });
    return { code: 0, data: { invalid_id_list: [], not_existed_id_list: [], pending_approval_id_list: [] } };
  } } } } as never);
  return adds;
}

const audits = (app: App) => all<{ action: string; target: string; detail: string }>(app.db, "select action, target, detail from audit_events where action = 'lark.invite' order by id");

describe("lark_invite: people and bots into the owner's groups, as the owner", () => {
  beforeEach(() => {
    resetLarkAuthForTests();
    for (const c of Object.keys(CHATS)) forgetChatBots(c);
  });
  afterEach(() => {
    setLarkCliForTests(null);
    setLarkClient(null);
  });

  it("resolves people by unique name, email or open_id, and lists every problem at once", async () => {
    const app = await setup();
    fakeCli();
    const [r] = await resolveInvites(app, [{ chat_id: "oc_a", people: ["小王", "li2@example.com", ZHAO] }]);
    expect(r).toMatchObject({ chatId: "oc_a", chatName: "项目 A 讨论群" });
    expect(r.people).toEqual([
      { openId: WANG, name: "小王", email: "wang@example.com" },
      { openId: LI2, name: "小李", email: "li2@example.com" },
      { openId: ZHAO, name: "小赵", email: "zhao@example.com" },
    ]);
    // Remembered: next time from lark_people, with lark-cli's open_id.
    expect(await all(app.db, "select cli_open_id from lark_people where name = '小王'")).toEqual([{ cli_open_id: WANG }]);

    // (A fresh library: 小李 above is now known locally, and a name known once is taken from there.)
    const err = await resolveInvites(await setup(), [
      { chat_id: "oc_a", people: ["小李", "小孙", id("f")] },
      { chat_id: "oc_p2p", people: ["小王"] },
      { chat_id: "oc_gone", bots: ["不认识的机器人"] },
    ]).catch((e: Error) => e);
    const msg = (err as Error).message;
    // Same name: candidates with email, department and open_id; no guessing.
    expect(msg).toContain("“小李”有 2 个人");
    expect(msg).toContain("li1@example.com，研发-前端");
    expect(msg).toContain(LI2);
    expect(msg).toContain("没有叫“小孙”的人");
    expect(msg).toContain("取不到名字");
    expect(msg).toContain("单聊");
    expect(msg).toContain("读不到群 oc_gone");
    expect(msg).toContain("bots_seen_in");
  });

  it("knows omem's bot as self and other bots by name once seen in a group", async () => {
    const app = await setup();
    fakeCli();
    expect((await resolveInvites(app, [{ chat_id: "oc_a", bots: ["self"] }]))[0].bots).toEqual([{ appId: "cli_omem", name: "omem 助手" }]);
    expect((await resolveInvites(app, [{ chat_id: "oc_a", bots: ["cli_daily"] }]).catch((e: Error) => e.message))).toContain("不知道 cli_daily 是哪个机器人");
    const [r] = await resolveInvites(app, [{ chat_id: "oc_a", bots: ["日报助手"] }], ["oc_other"]);
    expect(r.bots).toEqual([{ appId: "cli_daily", name: "日报助手" }]);
    expect(await knownBots(app)).toEqual({ cli_daily: "日报助手" });
    // Learned: the app_id works from now on, without bots_seen_in.
    expect((await resolveInvites(app, [{ chat_id: "oc_a", bots: ["cli_daily"] }]))[0].bots[0].name).toBe("日报助手");
  });

  it("checks the submitted names against the policy and the resolved people against the invite approval", async () => {
    const app = await setup();
    const cli = fakeCli();
    const ctx = await turn(app, { ownerAsked: true });
    app.config.security.operationRules = [{ id: "invite", revision: 1, enabled: true, action: "approve",
      match: { kind: "tool", name: "lark_invite", args: [{ jsonPath: "$.invites[0].people[0]", regex: "^小王$" }] } }];
    await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王"] }], reason: "联调" });
    const [rule] = await listAsks(app);
    await answerAsk(app, rule.id, { approved: true, by: "owner" });
    expect(cli.creates()).toHaveLength(0);
    const [invite] = await listAsks(app, { status: "pending" });
    expect(invite.question).toContain("wang@example.com");
    expect((await answerAsk(app, invite.id, { approved: true, by: "owner" })).result).toContain("已用本人身份");
    expect(cli.creates()).toHaveLength(1);
  });

  it("asks the owner once for people, runs the approved list in batches, and reports each group", async () => {
    const app = await setup();
    const cli = fakeCli();
    const ctx = await turn(app, { ownerAsked: true });
    const args = { invites: [{ chat_id: "oc_a", people: ["小王", "小赵", QIAN], bots: ["self"] }, { chat_id: "oc_b", people: ["wang@example.com"] }], reason: "项目 A 下周开始联调" };
    const held = await callTool(ctx, "lark_invite", args);
    expect(held.text).toContain("需要本人批准");
    expect(cli.creates()).toHaveLength(0);
    const asks = await listAsks(app);
    expect(asks).toHaveLength(1);
    const q = asks[0].question;
    for (const s of ["项目 A 讨论群", "项目 B 值班群", "小王（wang@example.com）", "小赵（zhao@example.com）", "小钱", "机器人 omem 助手", "项目 A 下周开始联调", "一次全部执行"]) expect(q).toContain(s);
    // Held as ids only: approving runs exactly what the card showed.
    expect(asks[0].args).toEqual({ invites: [{ chat_id: "oc_a", people: [WANG, ZHAO, QIAN], bots: ["cli_omem"] }, { chat_id: "oc_b", people: [WANG] }], reason: "项目 A 下周开始联调" });

    // The same call again: no second card.
    expect((await callTool(ctx, "lark_invite", args)).text).toContain("正在等本人批准");
    expect(await listAsks(app)).toHaveLength(1);

    const answered = await answerAsk(app, asks[0].id, { approved: true, by: "owner" });
    const creates = cli.creates();
    expect(creates.map((c) => [c[c.indexOf("--chat-id") + 1], c[c.indexOf("--member-id-type") + 1]])).toEqual([["oc_a", "open_id"], ["oc_a", "app_id"], ["oc_b", "open_id"]]);
    expect(creates.every((c) => c.includes("--succeed-type") && c.at(-1) === "user")).toBe(true);
    expect(answered.result).toContain("已用本人身份把 小王（wang@example.com）、机器人 omem 助手 拉进「项目 A 讨论群」");
    expect(answered.result).toContain("等群主或管理员审批：小赵（zhao@example.com）");
    expect(answered.result).toContain("无效（离职、不可见或应用未启用）：小钱（qian@example.com）");
    expect(answered.result).toContain("拉进「项目 B 值班群」");
    const log = await audits(app);
    expect(log.map((a) => a.target)).toEqual(["oc_a", "oc_b"]);
    expect(JSON.parse(log[0].detail)).toMatchObject({ runId: ctx.runId, approved: true, result: { pending: ["小赵（zhao@example.com）"] } });
  });

  it("splits more than 50 people into batches", async () => {
    const app = await setup();
    const cli = fakeCli();
    const many = Array.from({ length: 60 }, (_, i) => `ou_${String(i).padStart(32, "0")}`);
    for (const [i, x] of many.entries()) await rememberPerson(app, { cliOpenId: x, name: `同事${i}`, email: `p${i}@example.com` });
    const ctx = await turn(app, { ownerAsked: true });
    await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", people: many }], reason: "全组进群" });
    await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner" });
    expect(cli.creates().map((c) => JSON.parse(c[c.indexOf("--data") + 1]).id_list.length)).toEqual([50, 10]);
  });

  it("does nothing when the owner refuses", async () => {
    const app = await setup();
    const cli = fakeCli();
    const ctx = await turn(app, { ownerAsked: true });
    await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王"] }], reason: "联调" });
    await answerAsk(app, (await listAsks(app))[0].id, { approved: false, by: "owner", text: "先别拉" });
    expect(cli.creates()).toHaveLength(0);
    expect(await audits(app)).toHaveLength(0);
  });

  it("adds bots it can name directly, tells the agent to report it, and audits", async () => {
    const app = await setup();
    const cli = fakeCli();
    // Not a turn the owner asked in: bots still join directly by default.
    const ctx = await turn(app, { ownerAsked: false });
    const out = await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["日报助手", "self"] }], reason: "日报发到这个群", bots_seen_in: ["oc_other"] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("已用本人身份把 机器人 日报助手、机器人 omem 助手 拉进「项目 A 讨论群」");
    expect(out.text).toContain("告诉本人");
    expect(await listAsks(app)).toHaveLength(0);
    expect(JSON.parse(cli.creates()[0][cli.creates()[0].indexOf("--data") + 1]).id_list).toEqual(["cli_daily", "cli_omem"]);
    expect(JSON.parse((await audits(app))[0].detail)).toMatchObject({ approved: false, bots: [{ appId: "cli_daily", name: "日报助手" }, { appId: "cli_omem", name: "omem 助手" }] });
    // A bare app_id omem has never seen is refused, not added.
    const bare = await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["cli_unknown"] }], reason: "试试" });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain("bots_seen_in");
    expect(cli.creates()).toHaveLength(1);
  });

  it("with botApproval, bots wait too, except omem's own bot in a turn the owner asked for", async () => {
    const app = await setup();
    testLarkConfig(app).invite.botApproval = true;
    const cli = fakeCli();
    expect((await callTool(await turn(app, { ownerAsked: false }), "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["self"] }], reason: "回复群里的问题" })).text).toContain("需要本人批准");
    expect(cli.creates()).toHaveLength(0);
    const asked = await turn(app, { ownerAsked: true });
    expect((await callTool(asked, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["self"] }], reason: "回复群里的问题" })).text).toContain("拉进「项目 A 讨论群」");
    expect(cli.creates()).toHaveLength(1);
    // Another bot, even when the owner asked: waits.
    expect((await callTool(asked, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["日报助手"] }], reason: "日报", bots_seen_in: ["oc_other"] })).text).toContain("需要本人批准");
    expect(await listAsks(app)).toHaveLength(2);
  });

  it("asks for the whole call when people and bots are mixed, even in a turn the owner asked for", async () => {
    const app = await setup();
    const cli = fakeCli();
    const out = await callTool(await turn(app, { ownerAsked: true }), "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["self"] }, { chat_id: "oc_b", people: ["小王"] }], reason: "联调" });
    expect(out.text).toContain("需要本人批准");
    expect(cli.creates()).toHaveLength(0);
    expect((await listAsks(app))[0].question).toContain("机器人 omem 助手");
  });

  it("adds people with omem's bot to the group it is being talked to in, without a card", async () => {
    const app = await setup();
    const cli = fakeCli();
    const adds = fakeBot();
    await rememberPerson(app, { cliOpenId: WANG, botOpenId: "ou_bot_wang", name: "小王", email: "wang@example.com" });
    const out = await callTool(await groupTurn(app, "owner"), "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王"] }], reason: "一起看问题" });
    expect(out.text).toContain("已用机器人把 小王（wang@example.com） 拉进「项目 A 讨论群」");
    expect(adds).toEqual([{ chat: "oc_a", type: "open_id", ids: ["ou_bot_wang"] }]);
    expect(await listAsks(app)).toHaveLength(0);
    expect(cli.creates()).toHaveLength(0);
    // Another group: the owner's card as before, even from a group turn.
    expect((await callTool(await groupTurn(app, "owner"), "lark_invite", { invites: [{ chat_id: "oc_b", people: ["小王"] }], reason: "值班" })).text).toContain("需要本人批准");
  });

  it("a member's request waits for the owner's card; approved, the bot adds where it can and the owner's identity elsewhere", async () => {
    const app = await setup();
    const cli = fakeCli();
    const adds = fakeBot();
    await createUser(app, { id: "zhou", name: "小周" });
    await rememberPerson(app, { cliOpenId: WANG, botOpenId: "ou_bot_wang", name: "小王", email: "wang@example.com" });
    const ctx = await groupTurn(app, "zhou");
    const out = await callTool(ctx, "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王"] }, { chat_id: "oc_b", people: ["小王"] }], reason: "小周要一起排查" });
    expect(out.text).toContain("不用让对方自己去找本人");
    const [ask] = await listAsks(app, { status: "pending" });
    // The card is the owner's, and names who asked.
    expect(ask.userId).toBe("owner");
    expect(ask.question).toContain("小周 请助手");
    expect(adds).toHaveLength(0);
    // The member cannot approve it.
    await expect(answerAsk(app, ask.id, { approved: true, by: "zhou" })).rejects.toThrow();
    const answered = await answerAsk(app, ask.id, { approved: true, by: "owner" });
    expect(answered.result).toContain("已用机器人把 小王（wang@example.com） 拉进「项目 A 讨论群」");
    expect(answered.result).toContain("已用本人身份把 小王（wang@example.com） 拉进「项目 B 值班群」");
    expect(adds).toEqual([{ chat: "oc_a", type: "open_id", ids: ["ou_bot_wang"] }]);
    expect(cli.creates().map((c) => c[c.indexOf("--chat-id") + 1])).toEqual(["oc_b"]);
    expect(JSON.parse((await audits(app))[0].detail)).toMatchObject({ approved: true, requestedBy: "zhou" });
  });

  it("a member's request for their own group: the bot adds who it can, the rest go on the owner's card", async () => {
    const app = await setup();
    const cli = fakeCli();
    const adds = fakeBot();
    await createUser(app, { id: "zhou", name: "小周" });
    await rememberPerson(app, { cliOpenId: WANG, botOpenId: "ou_bot_wang", name: "小王", email: "wang@example.com" });
    await rememberPerson(app, { cliOpenId: ZHAO, name: "小赵", email: "zhao@example.com" });
    const out = await callTool(await groupTurn(app, "zhou"), "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王", "小赵"] }], reason: "一起排查" });
    expect(out.text).toContain("已用机器人把 小王（wang@example.com）");
    expect(out.text).toContain("需要本人批准");
    expect(adds).toHaveLength(1);
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.args).toEqual({ invites: [{ chat_id: "oc_a", people: [ZHAO] }], reason: "一起排查" });
    expect(cli.creates()).toHaveLength(0);
  });

  it("a member's request for groups they are in: their own card, their own identity for who the bot cannot add", async () => {
    const app = await setup();
    const cli = fakeCli();
    const adds = fakeBot();
    await createUser(app, { id: "zhou", name: "小周" });
    await storeConnection(app, { userId: "zhou", provider: "lark", accountId: "zhou_lark", accountName: "小周", scopes: scopesFor("lark", ["messages", "chat-invite", "docs"]), accessToken: "test-token" });
    memberChats = ["oc_a", "oc_b"];
    try {
      await rememberPerson(app, { cliOpenId: WANG, botOpenId: "ou_bot_wang", name: "小王", email: "wang@example.com" });
      const out = await callTool(await groupTurn(app, "zhou"), "lark_invite", { invites: [{ chat_id: "oc_b", people: ["小王"] }], reason: "一起值班" });
      expect(out.text).toContain("卡片发给了提出的人自己");
      const [ask] = await listAsks(app, { status: "pending" });
      expect(ask.userId).toBe("zhou");
      expect(ask.question).toContain("以你的身份");
      const answered = await answerAsk(app, ask.id, { approved: true, by: "zhou" });
      expect(answered.result).toContain("已用小周的身份把 小王（wang@example.com） 拉进「项目 B 值班群」");
      expect(adds).toHaveLength(0);
      expect(cli.createdAs()).toEqual(["zhou"]);
      expect(await all(app.db, "select actor from audit_events where action = 'lark.invite'")).toEqual([{ actor: "zhou" }]);
      // A group they are not in still goes to the owner; mixed lists are split.
      memberChats = ["oc_a"];
      const mixed = await callTool(await groupTurn(app, "zhou"), "lark_invite", { invites: [{ chat_id: "oc_a", people: ["小王"] }, { chat_id: "oc_b", people: ["小王"] }], reason: "x" });
      expect(mixed.text).toContain("分两次调用");
    } finally {
      memberChats = [];
    }
  });

  it("is not for outside agents, nor for a member outside omem's own runs", async () => {
    const app = await setup();
    const cli = fakeCli();
    const ctx = await turn(app, { ownerAsked: true });
    await createUser(app, { id: "sun", name: "小孙" });
    const other = await callTool({ ...ctx, userId: "sun", larkChats: undefined }, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["self"] }], reason: "x" });
    expect(other.isError).toBe(true);
    const outside = await callTool({ ...ctx, larkChats: undefined }, "lark_invite", { invites: [{ chat_id: "oc_a", bots: ["self"] }], reason: "x" });
    expect(outside.text).toContain("omem 自己的运行");
    expect(cli.creates()).toHaveLength(0);
  });

  it("rules bring omem's bot in through the same call", async () => {
    const app = await setup();
    const cli = fakeCli();
    await inviteOwnBot(app, "oc_a");
    expect(cli.creates()[0]).toEqual(expect.arrayContaining(["--member-id-type", "app_id", "--as", "user"]));
    expect(JSON.parse(cli.creates()[0][cli.creates()[0].indexOf("--data") + 1]).id_list).toEqual(["cli_omem"]);
  });
});

/** omem's bot making groups: records each create, says who is in afterwards, and resolves emails. */
function fakeGroupBot(opts: { members?: (type: string, data: any) => string[]; userIds?: Record<string, string>; createCode?: number } = {}) {
  const made: { params: any; data: any }[] = [];
  const sent: { chat: string; content: string }[] = [];
  const lookups: string[][] = [];
  let last: { type: string; data: any } | null = null;
  setLarkClient({
    im: {
      chat: { create: async ({ params, data }: any) => {
        made.push({ params, data });
        if (opts.createCode) return { code: opts.createCode, msg: "app has no permission: im:chat:create" };
        last = { type: params.user_id_type, data };
        return { code: 0, data: { chat_id: "oc_new" } };
      } },
      chatMembers: { get: async ({ params }: any) => {
        const ids = opts.members ? opts.members(params.member_id_type, last!.data) : [last!.data.owner_id, ...last!.data.user_id_list];
        return { code: 0, data: { items: ids.map((member_id) => ({ member_id })), has_more: false } };
      } },
      message: { create: async ({ data }: any) => {
        sent.push({ chat: data.receive_id, content: data.content });
        return { code: 0, data: { message_id: "om_first" } };
      } },
    },
    contact: { user: { batchGetId: async ({ data }: any) => {
      lookups.push(data.emails);
      return { code: 0, data: { user_list: data.emails.filter((e: string) => opts.userIds?.[e]).map((e: string) => ({ email: e, user_id: opts.userIds![e] })) } };
    } } },
  } as never);
  return { made, sent, lookups };
}

const createAudits = (app: App) => all<{ target: string; detail: string }>(app.db, "select target, detail from audit_events where action = 'lark.chat-create' order by id");

describe("lark_chat_create: a new group made by omem's bot, owned by whoever asks", () => {
  beforeEach(() => resetLarkAuthForTests());
  afterEach(() => {
    setLarkCliForTests(null);
    setLarkClient(null);
  });

  async function groupApp() {
    const app = await setup();
    testLarkConfig(app).enabled = true;
    testLarkConfig(app).ownerOpenId = "ou_bot_owner";
    await rememberPerson(app, { botOpenId: "ou_bot_owner", userId: "u_owner", name: "本人" });
    return app;
  }

  it("the owner's own words: one call with everyone in it, the owner owns it, the bot posts first and audits", async () => {
    const app = await groupApp();
    fakeCli();
    await rememberPerson(app, { cliOpenId: WANG, userId: "u_wang", name: "小王", email: "wang@example.com" });
    // The bot has not seen 小李 yet: found by email; 小赵 turns out not to be in the group afterwards.
    const bot = fakeGroupBot({ userIds: { "li2@example.com": "u_li2", "zhao@example.com": "u_zhao" }, members: (_t, d) => [d.owner_id, "u_wang", "u_li2"] });
    const ctx = await turn(app, { ownerAsked: true });
    const out = await callTool(ctx, "lark_chat_create", { name: "退款改造讨论", people: ["小王", "li2@example.com", ZHAO], message: "拉这个群聊一下退款改造的排期。", reason: "本人要和他们对齐退款改造" });
    expect(out.isError).toBe(false);
    expect(bot.made).toHaveLength(1);
    expect(bot.made[0].params).toMatchObject({ user_id_type: "user_id", set_bot_manager: true });
    expect(bot.made[0].data).toMatchObject({ name: "退款改造讨论", owner_id: "u_owner", user_id_list: ["u_wang", "u_li2", "u_zhao"], chat_mode: "group", chat_type: "private" });
    expect(bot.lookups).toEqual([["li2@example.com", "zhao@example.com"]]);
    expect(out.text).toContain("已用 omem 的机器人建群「退款改造讨论」（oc_new），群主是本人");
    expect(out.text).toContain("拉进了：小王（wang@example.com）、小李（li2@example.com）");
    expect(out.text).toContain("没拉进（离职、不可见、外部联系人，或机器人只认得 ta 的另一种 id）：小赵（zhao@example.com）");
    expect(bot.sent).toEqual([{ chat: "oc_new", content: expect.stringContaining("退款改造的排期") }]);
    expect(await listAsks(app)).toHaveLength(0);
    const [a] = await createAudits(app);
    expect(a.target).toBe("oc_new");
    expect(JSON.parse(a.detail)).toMatchObject({ name: "退款改造讨论", result: { failed: ["小赵（zhao@example.com）"] } });
    // The same call again in this run carries the same uuid: Feishu gives back the same group.
    await callTool(ctx, "lark_chat_create", { name: "退款改造讨论", people: ["小王", "li2@example.com", ZHAO], message: "拉这个群聊一下退款改造的排期。", reason: "本人要和他们对齐退款改造" });
    expect(bot.made[1].params.uuid).toBe(bot.made[0].params.uuid);
  });

  it("not the owner's own words: a card first; approved, the group is made", async () => {
    const app = await groupApp();
    fakeCli();
    await rememberPerson(app, { cliOpenId: WANG, userId: "u_wang", name: "小王", email: "wang@example.com" });
    const bot = fakeGroupBot();
    const out = await callTool(await turn(app, { ownerAsked: false }), "lark_chat_create", { name: "值班交接", people: ["小王"], reason: "规则要求交接" });
    expect(out.text).toContain("需要本人批准");
    expect(bot.made).toHaveLength(0);
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask).toMatchObject({ userId: "owner", tool: "lark_chat_create", args: { name: "值班交接", people: [WANG], reason: "规则要求交接" } });
    expect(ask.question).toContain("新建群「值班交接」，你当群主");
    expect(ask.question).toContain("- 小王（wang@example.com）");
    const answered = await answerAsk(app, ask.id, { approved: true, by: "owner" });
    expect(answered.result).toContain("已用 omem 的机器人建群「值班交接」");
    expect(bot.made[0].data).toMatchObject({ owner_id: "u_owner", user_id_list: ["u_wang"] });
    expect(JSON.parse((await createAudits(app))[0].detail)).toMatchObject({ approved: true });
  });

  it("a member's own words: the member owns the group, the owner is not in it, no card, and the run may post there", async () => {
    const app = await groupApp();
    fakeCli();
    await createUser(app, { id: "zhou", name: "小周" });
    await linkIdentity(app, "zhou", "lark", "ou_bot_zhou", { kind: "alias" });
    // Only the bot's open_id is known for 小王, and none of the user_ids: the bot's open_ids it is.
    await rememberPerson(app, { cliOpenId: WANG, botOpenId: "ou_bot_wang", name: "小王", email: "wang@example.com" });
    const bot = fakeGroupBot();
    const ctx = await groupTurn(app, "zhou");
    const out = await callTool(ctx, "lark_chat_create", { name: "小周的排查群", people: ["小王"], reason: "小周要和小王排查" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("群主是小周");
    expect(bot.made[0].params.user_id_type).toBe("open_id");
    expect(bot.made[0].data).toMatchObject({ owner_id: "ou_bot_zhou", user_id_list: ["ou_bot_wang"] });
    expect(JSON.stringify(bot.made[0].data)).not.toContain("ou_bot_owner");
    expect(await listAsks(app)).toHaveLength(0);
    expect(ctx.larkChats).toContain("oc_new");
    expect(JSON.parse((await createAudits(app))[0].detail)).toMatchObject({ requestedBy: "zhou" });
  });

  it("lists every problem at once, and makes nothing", async () => {
    const app = await groupApp();
    fakeCli();
    await createUser(app, { id: "sun", name: "小孙" });
    const bot = fakeGroupBot();
    const ctx = await groupTurn(app, "sun");
    // 小孙 has never talked to the bot and has no email; 小钱's email the bot cannot resolve; nobody called 小张.
    const out = await callTool(ctx, "lark_chat_create", { name: "x", people: ["小钱", "小张"], bots: ["unknown-bot"], reason: "x" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("小孙在 omem 的机器人那边还没有飞书身份");
    expect(out.text).toContain("通讯录里没有叫“小张”的人");
    expect(out.text).toContain("不认识机器人“unknown-bot”");
    expect(out.text).toContain("小钱（qian@example.com）：omem 的机器人查不到这个人");
    expect(bot.made).toHaveLength(0);
  });

  it("is not for outside agents; a missing scope says how to fix it", async () => {
    const app = await groupApp();
    fakeCli();
    await rememberPerson(app, { cliOpenId: WANG, userId: "u_wang", name: "小王", email: "wang@example.com" });
    const bot = fakeGroupBot({ createCode: 99991672 });
    const ctx = await turn(app, { ownerAsked: true });
    const outside = await callTool({ ...ctx, larkChats: undefined }, "lark_chat_create", { name: "x", people: ["小王"], reason: "x" });
    expect(outside.text).toContain("omem 自己的运行");
    expect(bot.made).toHaveLength(0);
    const out = await callTool(ctx, "lark_chat_create", { name: "x", people: ["小王"], reason: "x" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("im:chat:create");
    expect(JSON.parse((await createAudits(app))[0].detail).error).toContain("99991672");
  });
});

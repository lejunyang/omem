import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { receive, registerThreadSender } from "../../../../../src/kernel/agent/session/inbox.ts";
import { getRun, waitForRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../../src/kernel/agent/session/sessions.ts";
import { findThread, threadMessages } from "../../../../../src/kernel/agent/session/threads.ts";
import { forgetJsapiTicketForTests, handleMessageAction, jsapiSignature } from "../../../../../src/adapters/channels/lark/bot/lark-message-action.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { App } from "../../../../../src/core/app.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { boot } from "../../../../../src/main.ts";
import { addressed } from "../../../../../src/loops/rules/store.ts";
import { handlingOf } from "../../../../../src/kernel/runs/handling.ts";
import { testApp, writeHomeConfig, testLarkConfig } from "../../../../helpers.ts";

const OWNER_OPEN = `ou_${"o".repeat(32)}`;
const WANG = `ou_${"a".repeat(32)}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

type Call = { what: string; args: any };
/** The main bot as Feishu answers it: tickets, downloads, messages and groups; anything else says ok. */
function fakeBot(calls: Call[], opts: { ticket?: string; deny?: boolean; botIn?: string[]; members?: Record<string, string[]>; messageChat?: Record<string, string> } = {}) {
  let n = 0;
  const handlers: Record<string, (a: any) => unknown> = {
    request: (a) => {
      calls.push({ what: `request ${a.method} ${a.url}`, args: a });
      if (a.url === "/open-apis/jssdk/ticket/get") return { code: 0, data: { ticket: opts.ticket ?? "tk1", expire_in: 7200 } };
      const inChat = /\/chats\/([^/]+)\/members\/is_in_chat$/.exec(a.url);
      if (inChat) return { code: 0, data: { is_in_chat: (opts.botIn ?? []).includes(decodeURIComponent(inChat[1])) } };
      if (String(a.url).startsWith("/open-apis/im/v1/images/")) return opts.deny ? Buffer.from('{"code":234001,"msg":"no"}') : PNG;
      return { code: 0, data: {} };
    },
    "im.message.create": (a) => {
      calls.push({ what: "message.create", args: a });
      return { code: 0, data: { message_id: `om_sent${++n}`, chat_id: a.params.receive_id_type === "chat_id" ? a.data.receive_id : "oc_dm_new" } };
    },
    "im.chat.create": (a) => {
      calls.push({ what: "chat.create", args: a });
      return { code: 0, data: { chat_id: "oc_track" } };
    },
    "im.chatMembers.get": (a) => ({ code: 0, data: { items: (opts.members?.[a.path.chat_id] ?? []).map((id) => ({ member_id: id })), has_more: false } }),
    "im.chat.get": (a) => ((opts.botIn ?? []).includes(a.path.chat_id) ? { code: 0, data: { name: "项目 A 讨论群", chat_mode: "group" } } : { code: 232011, msg: "not in chat" }),
    "im.message.get": (a) => {
      const chat = opts.messageChat?.[a.path.message_id];
      return chat ? { code: 0, data: { items: [{ chat_id: chat }] } } : { code: 230002, msg: "no" };
    },
  };
  const proxy = (path: string[]): any =>
    new Proxy(async () => {}, {
      get: (_t, k) => (typeof k === "string" ? proxy([...path, k]) : undefined),
      apply: async (_t, _this, [a]) => (handlers[path.join(".")] ?? (() => ({ code: 0, data: {} })))(a),
    });
  setLarkClient(proxy([]), "ou_bot");
}

function configure(app: App) {
  app.config.webUrl = "https://omem.example.test/";
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).appId = "cli_test";
  testLarkConfig(app).webApp = true;
  testLarkConfig(app).ownerOpenId = OWNER_OPEN;
}

const picked = [
  { messageType: "text", sender: { name: "小王", open_id: WANG }, createTime: 1764990000, support: true, status: true, content: JSON.stringify({ text: "退款接口今天又超时了" }), openChatId: "oc_src", openMessageId: "om_1" },
  { messageType: "image", sender: { name: "小王", open_id: WANG }, createTime: 1764990060, support: true, status: true, content: JSON.stringify({ url: "https://open.feishu.cn/open-apis/im/v1/images/img_v3_abc" }), openChatId: "oc_src", openMessageId: "om_2" },
  { messageType: "unsupport", sender: { name: "小林" }, createTime: 1764990120, support: false, status: true, content: "[该消息类型暂不支持快捷操作]", openChatId: "oc_src", openMessageId: "om_3" },
];

describe("Feishu message action", () => {
  let app: App;
  let calls: Call[];
  beforeEach(async () => {
    app = await testApp();
    configure(app);
    calls = [];
    forgetJsapiTicketForTests();
    // The fallback reads the message's resource as the person (lark-cli): never a real account here.
    setLarkCliForTests(async (args) => {
      calls.push({ what: `cli ${args.slice(0, 2).join(" ")}`, args });
      throw new Error("no lark-cli in tests");
    });
  });
  afterEach(() => {
    setLarkClient(null);
    setLarkCliForTests(null);
  });

  it("signs JSSDK calls for omem's own pages only, fetching the ticket once", async () => {
    fakeBot(calls);
    const url = "https://omem.example.test/lark/?from=message_action&bdp_launch_query=%7B%7D#/";
    const s = await jsapiSignature(app, url);
    const plain = `jsapi_ticket=tk1&noncestr=${s.nonceStr}&timestamp=${s.timestamp}&url=https://omem.example.test/lark/?from=message_action&bdp_launch_query=%7B%7D`;
    expect(s).toMatchObject({ appId: "cli_test", signature: createHash("sha1").update(plain).digest("hex") });
    await jsapiSignature(app, url);
    expect(calls.filter((c) => c.what.includes("ticket"))).toHaveLength(1);
    await expect(jsapiSignature(app, "https://evil.example.test/lark/")).rejects.toThrow(/只给 omem 自己的页面签名/);
    testLarkConfig(app).webApp = false;
    await expect(jsapiSignature(app, url)).rejects.toThrow(/没有打开飞书网页应用/);
  });

  it("hands the messages to the owner's private chat as material, images kept as attachments", async () => {
    fakeBot(calls);
    await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_dm')");
    await run(app.db, "insert into lark_cursors(chat_id,name) values('oc_src','项目 A 讨论群')");
    const r = await handleMessageAction(app, "owner", { messages: picked, instruction: "查一下超时原因", deliver: "dm" });
    expect(r).toMatchObject({ chatId: "oc_dm", attachments: 1, link: "https://applink.feishu.cn/client/chat/open?openChatId=oc_dm" });
    // The opening card went into that chat; the turn quotes it.
    const opening = calls.find((c) => c.what === "message.create")!;
    expect(opening.args.data.receive_id).toBe("oc_dm");
    expect(opening.args.data.content).toContain("查一下超时原因");
    const t = (await findThread(app, r.conversationId))!;
    expect(t.key).toBe("oc_dm");
    const m = (await threadMessages(app, t.id)).find((x) => x.role === "user")!;
    expect(m.text).toBe("查一下超时原因");
    expect(m.meta.externalId).toBe("om_sent1");
    expect(m.meta.contextLabel).toBe("快捷操作选中的消息");
    expect(String(m.meta.context)).toContain("退款接口今天又超时了");
    expect(String(m.meta.context)).toContain("[图片1]");
    expect(String(m.meta.context)).toContain("飞书没给这条的内容");
    expect(String(m.meta.context)).toMatch(/「项目 A 讨论群」（chat_id=oc_src）.*om_1、om_2、om_3.*lark_read/s);
    expect((m.meta.attachments as { kind: string; label: string }[])[0]).toMatchObject({ kind: "image", label: "图片1" });
    expect((await getRun(app, r.runId!)).input.postAnswer).toBe(true);
    // The owner took these up himself: 有人找你 and the rules leave them alone.
    for (const id of ["om_1", "om_2", "om_3"]) expect(await addressed(app, `lark:${id}`)).toBe(true);
    expect(await handlingOf(app, "om_1")).toEqual([expect.objectContaining({ actor: "direct", decision: "taken", runId: r.runId })]);
  });

  it("finds a member's private chat by sending to their open_id; says what could not be fetched", async () => {
    fakeBot(calls, { deny: true });
    const u = await createUser(app, { name: "小王" });
    await linkIdentity(app, u.id, "lark", WANG);
    const r = await handleMessageAction(app, u.id, { messages: picked.slice(0, 2), instruction: "整理成事项", deliver: "dm" });
    expect(calls.find((c) => c.what === "message.create")!.args).toMatchObject({ params: { receive_id_type: "open_id" }, data: { receive_id: WANG } });
    expect(r.chatId).toBe("oc_dm_new");
    expect(r.attachments).toBe(0);
    expect(r.problems[0]).toMatch(/图片1/);
    // Feishu refused the address: the message's own resource was tried next.
    expect(calls.some((c) => c.what === "cli im +messages-mget")).toBe(true);
    // A member may bring the senders into their own new group too (ticking it is their OK; the bot adds them).
    const lin = `ou_${"l".repeat(32)}`;
    const g = await handleMessageAction(app, u.id, { messages: [...picked, { ...picked[0], sender: { name: "小林", open_id: lin }, openMessageId: "om_4" }], instruction: "拉群", deliver: "group", inviteSenders: true });
    expect(g.chatId).toBe("oc_track");
    expect(calls.find((c) => c.what === "chat.create")!.args.data.user_id_list).toEqual([lin]);
  });

  it("makes a tracking group, with the senders when the owner asks", async () => {
    fakeBot(calls);
    const r = await handleMessageAction(app, "owner", { messages: picked, instruction: "跟进退款超时", deliver: "group", inviteSenders: true });
    const made = calls.find((c) => c.what === "chat.create")!.args;
    expect(made.data.name).toBe("跟进：跟进退款超时");
    expect(made.data.owner_id).toBe(OWNER_OPEN);
    expect(made.data.user_id_list).toEqual([WANG]);
    expect(r).toMatchObject({ chatId: "oc_track", chatName: "跟进：跟进退款超时" });
    expect((await findThread(app, r.conversationId))!.key).toBe("oc_track");
    expect(String((await threadMessages(app, r.conversationId)).find((x) => x.role === "user")!.meta.context)).toContain("新建的群");
    expect(await all(app.db, "select action from audit_events where action = 'lark.chat-create'")).toHaveLength(1);
  });

  it("answers in the group the messages came from, quoting the last one; the owner brings the bot in", async () => {
    fakeBot(calls, { messageChat: { om_2: "oc_src" } });
    const cli: string[][] = [];
    setLarkCliForTests(async (args) => {
      cli.push(args);
      if (args[1] === "chats" && args[2] === "get") return { data: { chat_mode: "group", name: "项目 A 讨论群" } };
      if (args[1] === "chat.members") return { data: {} };
      throw new Error("no lark-cli in tests");
    });
    const src = await (await import("../../../../../src/adapters/channels/lark/bot/lark-message-action.ts")).chatSource(app, "owner", "oc_src");
    expect(src).toMatchObject({ kind: "group", botIn: false, canHere: true, botOpenId: "ou_bot" });
    const r = await handleMessageAction(app, "owner", { messages: picked, instruction: "回复他：已经在查了", deliver: "here" });
    // The owner's login added omem's own bot, and that is on record.
    const add = cli.find((a) => a[1] === "chat.members")!;
    expect(add).toEqual(expect.arrayContaining(["--chat-id", "oc_src", "--member-id-type", "app_id"]));
    expect(await all(app.db, "select target from audit_events where action = 'lark.invite-own-bot'")).toEqual([{ target: "oc_src" }]);
    // No opening card in the group: the turn quotes the newest picked message (om_3, which Feishu gave no content for but is still there).
    expect(calls.some((c) => c.what === "message.create")).toBe(false);
    expect(r).toMatchObject({ chatId: "oc_src", chatName: "项目 A 讨论群" });
    const m = (await threadMessages(app, r.conversationId)).find((x) => x.role === "user")!;
    expect(m.meta.externalId).toBe("om_3");
    expect(String(m.meta.context)).toMatch(/小林最后那条消息的回复.*群里的人都看得到/s);
    expect((await findThread(app, r.conversationId))!.key).toBe("oc_src");
    // A group the owner is not in (only reachable through the API): no bringing the bot in from there.
    setLarkCliForTests(async (args) => (args[0] === "api" ? { data: { is_in_chat: false } } : { data: { chat_mode: "group", name: "别的群" } }));
    expect(await (await import("../../../../../src/adapters/channels/lark/bot/lark-message-action.ts")).chatSource(app, "owner", "oc_far")).toMatchObject({ kind: "group", canHere: false, why: expect.stringContaining("你不在这个群里") });
  });

  it("offers the group to a member only when the bot is there and they are in it", async () => {
    const u = await createUser(app, { name: "小王" });
    await linkIdentity(app, u.id, "lark", WANG);
    fakeBot(calls, { botIn: ["oc_src"], members: { oc_src: [WANG] }, messageChat: { om_2: "oc_other" } });
    const mod = await import("../../../../../src/adapters/channels/lark/bot/lark-message-action.ts");
    expect(await mod.chatSource(app, u.id, "oc_src")).toMatchObject({ kind: "group", botIn: true, canHere: true });
    // The bot is not in oc_elsewhere and the owner need not be: the member's own connection says what it is.
    expect(await mod.chatSource(app, u.id, "oc_elsewhere")).toMatchObject({ kind: null, canHere: false, why: expect.stringContaining("连上自己的飞书"), authorize: expect.stringContaining("features=chat-invite") });
    await storeConnection(app, { userId: u.id, provider: "lark", accountId: "member_lark", accountName: "小王", scopes: scopesFor("lark", ["messages"]), accessToken: "test-token" });
    const asWho: (string | undefined)[] = [];
    let memberIsIn = true;
    setLarkCliForTests(async (args, _cwd, actor) => {
      asWho.push(actor);
      if (args[1] === "chats") return { data: { chat_mode: "group", name: "小王的项目群" } };
      if (args[0] === "api") return { data: { is_in_chat: memberIsIn } };
      throw new Error("no lark-cli in tests");
    });
    // In the group, the bot not: they bring it in with their own identity, once they allowed that.
    expect(await mod.chatSource(app, u.id, "oc_elsewhere")).toMatchObject({ kind: "group", name: "小王的项目群", botIn: false, canHere: false, why: expect.stringContaining("拉人进群"), authorize: expect.stringContaining("#/login?provider=lark&features=chat-invite") });
    expect(asWho).toEqual([u.id, u.id]);
    await storeConnection(app, { userId: u.id, provider: "lark", accountId: "member_lark", accountName: "小王", scopes: scopesFor("lark", ["messages", "chat-invite"]), accessToken: "test-token" });
    expect(await mod.chatSource(app, u.id, "oc_elsewhere")).toMatchObject({ kind: "group", botIn: false, canHere: true, why: null });
    const adds: { args: string[]; actor?: string }[] = [];
    setLarkCliForTests(async (args, _cwd, actor) => {
      if (args[1] === "chats") return { data: { chat_mode: "group", name: "小王的项目群" } };
      if (args[0] === "api") return { data: { is_in_chat: true } };
      if (args[1] === "chat.members") return adds.push({ args, actor }), { data: {} };
      throw new Error("no lark-cli in tests");
    });
    const r = await handleMessageAction(app, u.id, { messages: [{ ...picked[0], openChatId: "oc_elsewhere", openMessageId: "om_x" }], instruction: "回一下", deliver: "here" });
    expect(r.chatId).toBe("oc_elsewhere");
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatchObject({ actor: u.id, args: expect.arrayContaining(["--member-id-type", "app_id"]) });
    expect(await all(app.db, "select actor from audit_events where action = 'lark.invite-own-bot'")).toEqual([{ actor: u.id }]);
    memberIsIn = false;
    setLarkCliForTests(async (args, _cwd, actor) => {
      asWho.push(actor);
      if (args[1] === "chats") return { data: { chat_mode: "group", name: "小王的项目群" } };
      if (args[0] === "api") return { data: { is_in_chat: memberIsIn } };
      throw new Error("no lark-cli in tests");
    });
    expect(await mod.chatSource(app, u.id, "oc_elsewhere")).toMatchObject({ kind: null, name: null, canHere: false, why: "你不在这个群里" });
    await expect(handleMessageAction(app, u.id, { messages: [{ ...picked[0], openChatId: "oc_elsewhere" }], instruction: "回一下", deliver: "here" })).rejects.toThrow(/不在这个群里/);
    setLarkCliForTests(async () => { throw new Error("no lark-cli in tests"); });
    fakeBot(calls, { botIn: ["oc_src"], members: { oc_src: [] } });
    expect(await mod.chatSource(app, u.id, "oc_src")).toMatchObject({ kind: null, name: null, canHere: false, why: "你不在这个群里" });
    // A message from another chat cannot be the one replied to.
    fakeBot(calls, { botIn: ["oc_src"], members: { oc_src: [WANG] }, messageChat: { om_2: "oc_other" } });
    await expect(handleMessageAction(app, u.id, { messages: picked.slice(0, 2), instruction: "回一下", deliver: "here" })).rejects.toThrow(/不在这个群里/);
  });

  it("leaves the bot itself out of the senders to invite", async () => {
    fakeBot(calls);
    const fromBot = { ...picked[0], sender: { name: "助理", open_id: "ou_bot" }, openMessageId: "om_9" };
    await handleMessageAction(app, "owner", { messages: [picked[0], fromBot], instruction: "跟进", deliver: "group", inviteSenders: true });
    expect(calls.find((c) => c.what === "chat.create")!.args.data.user_id_list).toEqual([WANG]);
  });
});

it("a turn handed over with postAnswer posts its own answer into the thread", async () => {
  const seed = await testApp();
  writeHomeConfig(seed.home, {
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
  });
  const home = seed.home;
  seed.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const posted: { text: string; meta: Record<string, unknown> }[] = [];
  const off = registerThreadSender("action-test", async (_t, text, meta) => { posted.push({ text, meta }); });
  try {
    const r = await receive(app, { userId: "owner", channel: "action-test", chatId: "room", text: "整理一下", externalMessageId: "om_open", postAnswer: true, mergeMs: 0, meta: { messageAction: { count: 1 } } });
    expect((await waitForRun(app, r.runId!)).status).toBe("done");
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0].text).msgs).toEqual(["整理一下"]);
    expect(posted[0].meta.larkReplyTo).toBe("om_open");
    expect((await getRun(app, r.runId!)).output.channelDelivered).toBe(true);
    const chat = await receive(app, { userId: "owner", channel: "action-test", chatId: "room", isGroup: true, text: "看看昨天的进度", postAnswer: true, mergeMs: 0, meta: { chatAction: "here" } });
    expect((await waitForRun(app, chat.runId!)).status).toBe("done");
    expect(posted).toHaveLength(2);
    expect(posted[1].meta.larkReplyTo).toBeUndefined();
    expect((await getRun(app, chat.runId!)).output.channelDelivered).toBe(true);
  } finally {
    off();
  }
});

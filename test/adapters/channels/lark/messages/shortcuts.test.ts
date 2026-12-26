import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shortcutEntry, shortcutLinks, triggerCode } from "../../../../../web/src/lark/shortcut.ts";
import { handleChatAction } from "../../../../../src/adapters/channels/lark/bot/chat-action.ts";
import { recallBotMessage, recallTargets } from "../../../../../src/adapters/channels/lark/messages/chat-actions.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { rememberPerson } from "../../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { callTool, type ToolContext } from "../../../../../src/agents/tools.ts";
import { startServer } from "../../../../../src/app/http/server.ts";
import { all } from "../../../../../src/core/db.ts";
import { createApiToken, createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { getRun, runEvents } from "../../../../../src/kernel/agent/run/runs.ts";
import { findThread, threadMessages } from "../../../../../src/kernel/agent/session/threads.ts";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { toolAllowed } from "../../../../../src/kernel/identity/tools.ts";
import { audit } from "../../../../../src/kernel/identity/permissions.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

it("keeps the message link, identifies both empty launches, and leaves the workbench alone", () => {
  const [old, chat, create] = shortcutLinks("cli_test", "https://omem.example.test");
  expect(old.url).toBe("https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar");
  expect(shortcutEntry(new URLSearchParams())).toBeNull();
  for (const from of ["from", "required_launch_ability"]) {
    const message = new URLSearchParams({ [from]: "message_action" });
    expect(shortcutEntry(message)).toBe("message");
    expect(triggerCode(message)).toBeNull();
  }
  expect(chat.url).toBe(old.url);
  expect(new URL(create.url).searchParams.get("reload")).toBe("true");
  const page = new URL(new URL(create.url).searchParams.get("lk_target_url")!);
  expect(page.pathname).toBe("/lark/");
  expect(shortcutEntry(page.searchParams)).toBe("create");
  expect(shortcutEntry(new URLSearchParams("shortcut=chat"))).toBe("chat");
  expect(shortcutEntry(new URLSearchParams("bdp_launch_query={}"))).toBe("message");
  expect(triggerCode(new URLSearchParams("triggerCode=code"))).toBe("code");
});

it.each(["from=plus_menu_p2p", "from=plus_menu_group", "required_launch_ability=chat_action"])(
  "recognizes a chat plus launch before the shared trigger payload (%s)", scene => {
    const params = new URLSearchParams(scene);
    expect(shortcutEntry(params)).toBe("chat");
    for (const key of ["__trigger_id__", "trigger_id"]) {
      params.set("bdp_launch_query", JSON.stringify({ [key]: "one-time" }));
      const opened = new URLSearchParams(params.toString());
      expect(shortcutEntry(opened)).toBe("chat");
      expect(triggerCode(opened)).toBe("one-time");
    }
  },
);

describe("Feishu sidebar and group operations", () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  let writes: { action: string; data: any }[];
  let inGroup: boolean;
  let joined: boolean;
  let inPrivate: boolean;
  let sender: string;
  const record = (action: string, data: any) => {
    writes.push({ action, data });
    return { code: 0, data: {} };
  };
  beforeEach(async () => {
    app = await testApp();
    app.config.approvals.waitSeconds = 0;
    Object.assign(testLarkConfig(app), { enabled: true, webApp: true, appId: "cli_test", ownerOpenId: "ou_me" });
    inGroup = true;
    joined = true;
    inPrivate = true;
    sender = "cli_test";
    writes = [];
    setLarkCliForTests(async a => {
      if (a[1] === "+chat-list") return { data: { chats: inPrivate ? [{ chat_id: "oc_dm", name: "小林", chat_mode: "p2p", p2p_target_type: "user", p2p_target_id: "ou_peer" }] : [] } };
      if (a[1] === "chats") return { data: { name: "项目 A", chat_mode: a.includes("oc_dm") ? "p2p" : "group" } };
      if (a[0] === "api") return { data: { is_in_chat: true } };
      if (a[1] === "chat.members") return record("invite", a);
      if (a[1] === "+search-user") return { data: { users: [{ open_id: "ou_wang", localized_name: "小王" }, { open_id: "ou_other", localized_name: "小王" }] } };
      throw new Error("unexpected cli");
    });
    setLarkClient({
      request: async () => ({ code: 0, data: { is_in_chat: inGroup } }),
      im: {
        chat: {
          get: async ({ path }: any) => ({ code: 0, data: { name: "项目 A", chat_mode: path.chat_id === "oc_dm" ? "p2p" : "group" } }),
          update: async (a: any) => record("rename", a),
          create: async (a: any) => ({ ...record("create", a), data: { chat_id: "oc_new" } }),
        },
        chatMembers: { get: async ({ path, params }: any) => ({ code: 0, data: {
          items: params.member_id_type === "open_id" ? (joined && path.chat_id === "oc_group" ? [{ member_id: "ou_member" }] : []) : [{ member_id: "u_peer" }, { member_id: "u_wang" }],
        } }) },
        pin: { create: async (a: any) => record("pin", a), delete: async (a: any) => record("unpin", a) },
        message: {
          create: async (a: any) => ({ ...record("send", a), data: { chat_id: "oc_bot", message_id: "om_sent" } }),
          delete: async (a: any) => record("recall", a),
          get: async ({ path: { message_id: id } }: any) => ({ code: 0, data: { items: [{
            message_id: id, chat_id: id === "om_other" ? "oc_else" : id === "om_dm" ? "oc_dm" : "oc_group",
            deleted: id === "om_deleted", parent_id: id === "om_reply" ? "om_bot" : undefined,
            sender: id === "om_reply" || id === "om_user" ? { sender_type: "user", id: "ou_person" } : { sender_type: "app", id_type: "app_id", id: sender },
          }] } }),
        },
      },
    }, "ou_bot");
  });
  afterEach(() => {
    setLarkClient(null);
    setLarkCliForTests(null);
    app.db.close();
  });

  const ctx = (runId: string): ToolContext => ({ app, userId: "owner", runId, spaces: null, spaceId: "personal", tools: null, actor: "agent", larkChats: null });
  const groupTurn = () => handleChatAction(app, "owner", { action: "here", chatId: "oc_group", instruction: "总结今天的进展" });

  it("only accepts authenticated shortcut targets and checks the sender on the server", async () => {
    const member = await createUser(app, { name: "小林", role: "member" });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const post = async (user: string, path: string, payload: object) => server.inject({
        method: "POST", url: "/api/lark/" + path, headers: { authorization: "Bearer " + await createApiToken(app, user) }, payload,
      });
      const group = { chatId: "oc_group" };
      const target = { ...group, selected: "om_reply", messageId: "om_bot" };
      const options = await post("owner", "message-action/source", { ...group, messageIds: [target.selected] });
      expect(options.json()).toMatchObject({ kind: "group", canHere: true, recalls: [{ selected: "om_reply", messageId: "om_bot" }] });
      const peer = await post("owner", "message-action/source", { chatId: "oc_dm", chatShortcut: true });
      expect(peer.json()).toMatchObject({ kind: "p2p", peer: true, canHere: false, name: "小林" });
      expect((await post(member.id, "message-action/recall", { ...target, userId: "owner" })).statusCode).toBe(403);
      expect((await post("owner", "chat-action", { action: "here", instruction: "整理一下" })).statusCode).toBe(400);
      expect((await post("owner", "chat-action", { action: "create", chatId: "oc_group", instruction: "开个群", peer: "ou_fake" })).statusCode).toBe(400);
      expect(writes).toHaveLength(0);
      expect((await post("owner", "message-action/recall", target)).json()).toEqual({ recalled: true });
      expect(writes.map(w => w.action)).toEqual(["recall"]);
    } finally { await server.close(); }
  });

  it("hands the request to the private assistant, then includes the verified peer and an additional contact in one bot call", async () => {
    await rememberPerson(app, { name: "本人", botOpenId: "ou_me", userId: "u_me" });
    await rememberPerson(app, { name: "小林", cliOpenId: "ou_peer", userId: "u_peer" });
    await rememberPerson(app, { name: "小王", cliOpenId: "ou_wang", userId: "u_wang" });
    const r = await handleChatAction(app, "owner", { action: "create", chatId: "oc_dm", instruction: "再拉 xiaowang 讨论退款超时" });
    expect(r.chatId).toBe("oc_bot");
    expect(writes.map(w => w.action)).toEqual(["send"]);
    const message = (await threadMessages(app, r.conversationId)).find(m => m.role === "user")!;
    expect(message.text).toMatch(/lark_chat_create.*\n.*自动加入.*\n.*contact \+search-user.*先在这里问我.*\n再拉 xiaowang/);
    const result = await callTool(ctx(r.runId!), "lark_chat_create", { name: "退款超时排查", people: ["ou_wang"], reason: "讨论退款超时" });
    expect(result.isError).toBe(false);
    expect(writes[1].data.data).toMatchObject({ owner_id: "u_me", user_id_list: ["u_peer", "u_wang"], name: "退款超时排查" });
    const manage = await callTool(ctx(r.runId!), "lark_chat_manage", { chat_id: "oc_new", action: "rename", name: "退款超时跟进", reason: "补上进度" });
    expect(manage.isError).toBe(false);
    expect(writes[2]).toEqual({ action: "rename", data: { path: { chat_id: "oc_new" }, data: { name: "退款超时跟进" } } });
    expect(await listAsks(app)).toHaveLength(0);
  });

  it("never guesses a private peer, keeps separate requests apart and refuses ambiguous people before creating a group", async () => {
    inPrivate = false;
    await expect(handleChatAction(app, "owner", { action: "create", chatId: "oc_dm", instruction: "讨论退款" })).rejects.toThrow("无法确认私聊对方");
    expect(writes).toHaveLength(0);
    const r = await handleChatAction(app, "owner", { action: "create", instruction: "拉小王讨论退款" });
    const second = await handleChatAction(app, "owner", { action: "create", instruction: "另开一个群看进度" });
    expect(second.runId).not.toBe(r.runId);
    const result = await callTool(ctx(r.runId!), "lark_chat_create", { name: "退款讨论", people: ["小王"], reason: "新建群" });
    expect(result.text).toContain("不要猜");
    expect(writes.some(w => w.action === "create")).toBe(false);
    await callTool(ctx(second.runId!), "lark_chat_create", { name: "进度", people: [], reason: "新建群" });
    expect(writes.find(w => w.action === "create")?.data.data.user_id_list).toEqual([]);
  });

  it("uses a member's connection and the main app's ids, never the personal CLI mapping for a member", async () => {
    const member = await createUser(app, { name: "小周", role: "member" });
    await linkIdentity(app, member.id, "lark", "ou_member", { kind: "alias" });
    await storeConnection(app, { userId: member.id, provider: "lark", accountId: "member_lark", accountName: "小周", scopes: scopesFor("lark", ["messages"]), accessToken: "test-token" });
    await rememberPerson(app, { cliOpenId: "ou_peer", botOpenId: "ou_unrelated", name: "小王" });
    const actors: (string | undefined)[] = [];
    setLarkCliForTests(async (args, _cwd, actor) => {
      actors.push(actor);
      if (args[1] === "+chat-list") return { data: { chats: [{ chat_id: "oc_dm", name: "小林", chat_mode: "p2p", p2p_target_type: "user", p2p_target_id: "ou_peer" }] } };
      if (args[1] === "+search-user") return { data: { users: [{ open_id: "ou_peer", localized_name: "小林" }] } };
      throw new Error("unexpected cli");
    });
    const r = await handleChatAction(app, member.id, { action: "create", chatId: "oc_dm", instruction: "讨论退款" });
    const c = { ...ctx(r.runId!), userId: member.id };
    const result = await callTool(c, "lark_chat_create", { name: "退款", people: [], reason: "新建群" });
    expect(result.isError, result.text).toBe(false);
    expect(actors).toEqual([member.id, member.id]);
    expect(writes[1].data.data).toMatchObject({ owner_id: "ou_member", user_id_list: ["ou_peer"] });
    expect((await callTool(c, "lark_chat_manage", { action: "rename", chat_id: "oc_new", name: "新群", reason: "换群名" })).isError).toBe(true);
    expect(writes.map(w => w.action)).toEqual(["send", "create"]);
  });

  it("joins the specified group only on submit, runs without a quote and logs who brought in the bot", async () => {
    inGroup = false;
    const r = await groupTurn();
    expect(writes.map(w => w.action)).toEqual(["invite"]);
    expect(writes[0].data).toContain(JSON.stringify({ id_list: ["cli_test"] }));
    expect((await getRun(app, r.runId!)).input.postAnswer).toBe(true);
    expect((await findThread(app, r.conversationId))?.settings.group).toBe(true);
    expect((await threadMessages(app, r.conversationId))[0].meta.externalId).toBeUndefined();
    expect(JSON.stringify(await runEvents(app, r.runId!))).toContain("拉进当前群");
    expect(await all(app.db, "select actor from audit_events where action = 'lark.invite-own-bot'")).toEqual([{ actor: "owner" }]);
    await expect(handleChatAction(app, "owner", { action: "here", chatId: "oc_dm", instruction: "讨论退款" })).rejects.toThrow("单聊");
    expect(writes).toHaveLength(1);
  });

  it("does not publish an answer while the bot's invitation is awaiting a group admin", async () => {
    inGroup = false;
    setLarkCliForTests(async args => {
      if (args[1] === "chat.members") return { data: { pending_approval_id_list: ["cli_test"] } };
      if (args[1] === "chats") return { data: { chat_mode: "group" } };
      return { data: { is_in_chat: true } };
    });
    await expect(groupTurn()).rejects.toThrow("等群管理员批准");
    expect(writes).toHaveLength(0);
    expect(await all(app.db, "select id from runs where kind = 'ask'")).toHaveLength(0);
  });

  it("does not silently drop the private peer when the bot cannot address everyone in one call", async () => {
    await rememberPerson(app, { name: "小林", cliOpenId: "ou_peer", userId: "u_peer" });
    const r = await handleChatAction(app, "owner", { action: "create", chatId: "oc_dm", instruction: "讨论退款" });
    const result = await callTool(ctx(r.runId!), "lark_chat_create", { name: "退款讨论", people: [], reason: "新建群" });
    expect(result.text).toContain("一次加齐");
    expect(writes.map(w => w.action)).toEqual(["send"]);
  });

  it("only recalls the main app's own selected or directly quoted message and verifies it again at submission", async () => {
    const ids = ["om_user", "om_reply", "om_other", "om_deleted"];
    expect(await recallTargets(app, "owner", "oc_group", ids)).toEqual([{ selected: "om_reply", messageId: "om_bot" }]);
    expect(await recallTargets(app, "owner", "oc_group", ["om_bot"])).toEqual([{ selected: "om_bot", messageId: "om_bot" }]);
    const member = await createUser(app, { name: "小王" });
    await linkIdentity(app, member.id, "lark", "ou_wang");
    expect(await recallTargets(app, member.id, "oc_group", ids)).toEqual([]);
    await expect(recallBotMessage(app, member.id, "oc_group", "om_bot", "om_bot")).rejects.toThrow("没有撤回");
    sender = "cli_else";
    await expect(recallBotMessage(app, "owner", "oc_group", "om_reply", "om_bot")).rejects.toThrow("无法确认");
    sender = "cli_test";
    await expect(recallBotMessage(app, "owner", "oc_group", "om_user", "om_bot")).rejects.toThrow("无法确认");
    await recallBotMessage(app, "owner", "oc_group", "om_reply", "om_bot");
    expect(writes).toEqual([{ action: "recall", data: { path: { message_id: "om_bot" } } }]);
  });

  async function grantsTest(run: (user: string, grant: (...keys: string[]) => Promise<void>, server: Awaited<ReturnType<typeof startServer>>) => Promise<void>) {
    const member = await createUser(app, { name: "小林", role: "member" });
    await linkIdentity(app, member.id, "lark", "ou_member", { kind: "alias", appId: "cli_test" });
    const server = await startServer(app, { port: 0, quiet: true });
    const grant = async (...keys: string[]) => {
      const response = await server.inject({ method: "PUT", url: `/api/members/${member.id}/capabilities`,
        headers: { authorization: "Bearer " + await createApiToken(app, "owner") },
        payload: { preset: "member", overrides: keys.map(capability => ({ capability, scope_kind: "global", effect: "allow" })) },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    try { await run(member.id, grant, server); } finally { await server.close(); }
  }

  it("allows only the owner to grant recall, rechecking membership, sender and permission on submit", () => grantsTest(async (user, grant, server) => {
    const admin = await createUser(app, { name: "小王", role: "admin" });
    const target = { chatId: "oc_group", selected: "om_reply", messageId: "om_bot" };
    const request = async (id: string, action: string, payload: object) => server.inject({ method: "POST", url: "/api/lark/message-action/" + action,
      headers: { authorization: "Bearer " + await createApiToken(app, id) }, payload });
    const options = () => request(user, "source", { chatId: target.chatId, messageIds: [target.selected] });
    const submit = () => request(user, "recall", target);
    expect((await options()).json().recalls).toEqual([]);
    expect((await request(admin.id, "recall", target)).statusCode).toBe(403);
    const res = await server.inject({ method: "PUT", url: `/api/members/${user}/capabilities`,
      headers: { authorization: "Bearer " + await createApiToken(app, admin.id) },
      payload: { preset: "member", overrides: [{ capability: "lark.recall", scope_kind: "global", effect: "allow" }] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain("只有主人");
    await grant("lark.recall");
    expect(await toolAllowed(app, user, "lark_chat_manage")).toBe(false);
    expect((await options()).json().recalls).toEqual([{ selected: "om_reply", messageId: "om_bot" }]);
    joined = false;
    expect((await submit()).statusCode).toBe(403);
    expect((await options()).json().recalls).toEqual([]);
    joined = true;
    sender = "cli_other";
    expect((await submit()).statusCode).toBe(403);
    sender = "cli_test";
    expect((await submit()).json()).toEqual({ recalled: true });
    await grant();
    expect((await submit()).statusCode).toBe(403);
    expect(writes.map(w => w.action)).toEqual(["recall"]);
  }));

  it("requires the member’s own private chat and never falls back to another person’s connection", () => grantsTest(async (user, grant) => {
    await grant("lark.recall");
    await storeConnection(app, { userId: user, provider: "lark", accountId: "member_lark", accountName: "小林", scopes: scopesFor("lark", ["messages"]), accessToken: "test-token" });
    setLarkCliForTests(async (_args, _cwd, actor) => {
      expect(actor).toBe(user);
      return { data: { chats: inPrivate ? [{ chat_id: "oc_dm", chat_mode: "p2p", p2p_target_type: "bot", p2p_target_id: "ou_bot" }] : [] } };
    });
    expect(await recallTargets(app, user, "oc_dm", ["om_dm"])).toHaveLength(1);
    inPrivate = false;
    await expect(recallBotMessage(app, user, "oc_dm", "om_dm", "om_dm")).rejects.toThrow("无法确认");
    expect(writes).toEqual([]);
  }));

  it("separates pin from rename and rechecks each after private approval", () => grantsTest(async (user, grant) => {
    const turn = await handleChatAction(app, user, { action: "here", chatId: "oc_group", instruction: "保留排查结论" });
    const c = { ...ctx(turn.runId!), userId: user, larkChats: ["oc_group"] };
    const manage = (action: string) => callTool(c, "lark_chat_manage", {
      action, reason: "保留排查结论", ...(action === "rename" ? { name: "项目 A 进度" } : { message_id: "om_user" }),
    });
    const approve = async () => {
      const [ask] = await listAsks(app, { status: "pending", userId: user });
      expect(ask.userId).toBe(user);
      await answerAsk(app, ask.id, { by: user, approved: true });
    };
    expect(await toolAllowed(app, user, "lark_chat_manage")).toBe(false);
    await grant("lark.pin");
    expect(await toolAllowed(app, user, "lark_chat_manage")).toBe(true);
    expect((await manage("rename")).isError).toBe(true);
    expect((await manage("pin")).text).toContain("批准");
    expect(writes).toEqual([]);
    await approve();
    expect(writes.map(w => w.action)).toEqual(["pin"]);
    expect((await manage("unpin")).text).toContain("批准");
    await grant("lark.rename");
    await approve();
    expect((await manage("pin")).isError).toBe(true);
    expect((await manage("rename")).text).toContain("批准");
    joined = false;
    await approve();
    expect(writes.map(w => w.action)).toEqual(["pin"]);
    await audit(app, "owner", "lark.chat-create", "oc_group", { appId: "cli_test", result: { added: [], failed: [] } });
    expect((await manage("rename")).isError).toBe(true);
    joined = true;
    expect((await manage("rename")).text).toContain("已在");
    await grant("lark.pin");
    expect((await manage("unpin")).text).toContain("已在");
    expect(writes.map(w => w.action)).toEqual(["pin", "rename", "unpin"]);
  }));

  it("pins only after approval and rechecks the group, message and run scope", async () => {
    const c = ctx((await groupTurn()).runId!);
    const pin = { action: "pin", message_id: "om_user", reason: "保留排查结论" };
    await audit(app, "owner", "lark.chat-create", "oc_group", { appId: "cli_else", result: {} });
    await audit(app, "owner", "lark.chat-create", "oc_group", { appId: "cli_test", error: "失败" });
    expect((await callTool({ ...c, larkChats: [] }, "lark_chat_manage", pin)).isError).toBe(true);
    expect((await callTool(c, "lark_chat_manage", { ...pin, message_id: "om_other" })).isError).toBe(true);
    expect((await callTool(c, "lark_chat_manage", { ...pin, chat_id: "oc_dm" })).isError).toBe(true);
    expect((await callTool(c, "lark_chat_manage", pin)).text).toContain("批准");
    expect(writes).toHaveLength(0);
    const [ask] = await listAsks(app, { status: "pending" });
    expect(ask.args).toMatchObject({ chat_id: "oc_group", message_id: "om_user" });
    await answerAsk(app, ask.id, { approved: true, by: "owner" });
    expect(writes).toEqual([{ action: "pin", data: { data: { message_id: "om_user" } } }]);
    await audit(app, "owner", "lark.chat-create", "oc_group", { appId: "cli_test", result: { added: [], failed: [] } });
    await callTool(c, "lark_chat_manage", { ...pin, action: "unpin" });
    expect(writes[1].action).toBe("unpin");
    await callTool({ ...c, larkDraft: true }, "lark_chat_manage", pin);
    expect(writes).toHaveLength(2);
    expect(await listAsks(app, { status: "pending" })).toHaveLength(1);
  });

  it("requires approval for legacy groups, and neither refusal nor a different app may apply a requested name", async () => {
    const c = ctx((await groupTurn()).runId!);
    await audit(app, "owner", "lark.chat-create", "oc_group", { result: { added: [], failed: [] } });
    const rename = { action: "rename", name: "项目 A 进度", reason: "说明群用途" };
    await callTool(c, "lark_chat_manage", rename);
    const [first] = await listAsks(app, { status: "pending" });
    await answerAsk(app, first.id, { approved: false, by: "owner" });
    await callTool(c, "lark_chat_manage", rename);
    const [second] = await listAsks(app, { status: "pending" });
    testLarkConfig(app).appId = "cli_else";
    await answerAsk(app, second.id, { approved: true, by: "owner" });
    expect(writes).toHaveLength(0);
  });
});

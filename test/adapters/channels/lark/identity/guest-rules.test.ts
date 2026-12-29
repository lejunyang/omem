import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { setupLarkBot } from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { emitMemberAdded } from "../../../../../src/adapters/channels/lark/bot/rule-events.ts";
import { chatMembersChanged, setChatMemberListerForTests, syncChatMembers } from "../../../../../src/adapters/channels/lark/auth/lark-readers-sync.ts";
import { persistChatMessages } from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { capturedRuleMessage } from "../../../../../src/adapters/channels/lark/lark-personal.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { saveAgentSpec } from "../../../../../src/kernel/agent/prompt/specs.ts";
import { getRun, runEvents, waitForRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../../src/kernel/agent/session/sessions.ts";
import { setChatSettings } from "../../../../../src/kernel/agent/session/threads.ts";
import { groupUserCount, type ChannelEvent } from "../../../../../src/kernel/channels/events.ts";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { auditLog } from "../../../../../src/kernel/identity/permissions.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { listFirings, saveRule } from "../../../../../src/loops/rules/store.ts";
import { boot } from "../../../../../src/main.ts";
import { readyHome, testLarkConfig } from "../../../../helpers.ts";

const fake = (id: string, env: Record<string, string>) =>
  ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

describe("飞书访客提问和成员进群", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-guest-rule-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    lark: { ownerOpenId: "ou_owner", appId: "cli_bot", guests: { enabled: true, ownerPresent: "guest", perHour: 50 } },
    agents: { default: "fake", progress: { thinking: "off" }, roles: { gatekeeper: "allow" }, profiles: [
      fake("fake", { FAKE_MODE: "thread" }), fake("allow", { FAKE_SAY: '{"verdict":"answer","reason":"答疑"}' }),
    ] },
    sessions: { mergeMs: 0, contentWaitMs: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  setLarkCliForTests(async () => ({ data: {} }));
  const replies = new Map<string, string>();
  const ok = async () => ({ code: 0, data: {} });
  const bot = await setupLarkBot(app, "main", {
    request: async ({ url }: { url: string }) => url.includes("/bot/v3/info") ? { bot: { open_id: "ou_bot", app_name: "助手" } } : ok(),
    contact: { user: { get: async () => ({ code: 0, data: { user: { name: "小王" } } }) } },
    im: {
      chat: { get: async ({ path }: { path: { chat_id: string } }) => ({ data: { name: path.chat_id.startsWith("oc_other") ? "项目 A 讨论" : "项目 A 答疑" } }) },
      messageReaction: { create: async () => ({ code: 0, data: { reaction_id: "r" } }), delete: ok },
      message: {
        create: async () => ({ code: 0, data: { message_id: "om_note" } }),
        reply: async ({ path, data }: { path: { message_id: string }; data: { content: string } }) => {
          replies.set(path.message_id, data.content);
          return { code: 0, data: { message_id: "reply_" + path.message_id } };
        },
      },
    },
  });
  afterAll(async () => {
    bot.stop();
    setLarkCliForTests(null);
    await releaseAll();
    await server.close();
  });
  await linkIdentity(app, (await createUser(app, { id: "member", name: "小林" })).id, "lark", "ou_member");
  const profile = { prompt: "查值班手册。", tools: ["search"], guest: {} };
  saveAgentSpec(app, { ...profile, name: "duty", description: "值班答疑" }, "user");
  saveAgentSpec(app, { ...profile, name: "bound", description: "群里指定的回答者" }, "user");
  saveAgentSpec(app, { ...profile, name: "open", description: "成员在场时交给主助手", guest: { whenMemberPresent: "open" } }, "user");
  const selected = await saveRule(app, {
    name: "值班答疑", enabled: true, description: "项目 A 答疑群的访客交给值班档案",
    conditions: { all: [{ field: "sender.guest", op: "is", value: true }, { field: "chat.name", op: "matches", value: "^项目 A 答疑$" }] },
    actions: [{ type: "guest", spec: "duty" }],
  });
  const ordinary = await saveRule(app, { name: "原来的用户规则", description: "有人说话时通知", enabled: true,
    conditions: { field: "sender.kind", op: "equals", value: "user" }, actions: [{ type: "notify" }] });
  const arrivals: ChannelEvent[] = [];
  app.events.on("channel-events", ({ events }: { events: ChannelEvent[] }) => arrivals.push(...events.filter(e => e.kind === "member-added")));
  const enter = (chat: string, ...ids: string[]) => bot.memberAdded({
    chat_id: chat, event_id: "event_" + chat, users: ids.map(id => ({ user_id: { open_id: id }, name: id === "ou_member" ? "小林" : "小王" })),
  });
  const ask = async (chat: string, id: string, sender = "ou_guest", type = "group") => {
    await bot.message({
      sender: { sender_type: "user", sender_id: { open_id: sender } },
      message: {
        message_id: id, chat_id: chat, chat_type: type, message_type: "text", create_time: String(Date.now()),
        content: JSON.stringify({ text: (type === "group" ? "@_user_1 " : "") + "值班手册在哪？" }),
        mentions: type === "group" ? [{ key: "@_user_1", name: "助手", id: { open_id: "ou_bot" } }] : [],
      },
    });
    await bot.settled();
    const row = await one<{ id: string }>(app.db, "select id from runs where kind='guest' and json_extract(input,'$.messageId')=?", id);
    return row && await getRun(app, row.id);
  };

  it("动态选群，静态绑定优先，旧消息规则仍让开，访客以外的人照常由主助手回答", async () => {
    const picked = await ask("oc_duty", "om_ask");
    expect(picked).toMatchObject({ status: "done", input: { guestSpec: "duty", guestRuleId: selected.id, fullAccess: false } });
    expect(await runEvents(app, picked!.id)).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ guestRuleId: selected.id }) }));
    expect(replies.get("om_ask")).toContain("值班答疑");
    expect((await ask("oc_other", "om_other"))?.input.guestSpec).toBeUndefined();
    expect(replies.get("om_other")).toContain("受限模式");
    await setChatSettings(app, "lark", "oc_bound", { guestSpec: "bound" });
    expect((await ask("oc_bound", "om_bound"))?.input.guestSpec).toBe("bound");
    for (const sender of ["ou_member", "ou_owner"]) {
      const id = "om_" + sender;
      expect(await ask("oc_duty", id, sender)).toBeUndefined();
      expect(replies.get(id)).toContain(`<at id=${sender}></at>`);
    }
    expect(await listFirings(app, ordinary.id)).toEqual([]);
    expect((await listFirings(app, selected.id)).map(f => f.eventKey)).toEqual(["lark:om_ask"]);
  }, 120_000);

  it("采集消息保留旧发送人类型，群名单未知和已知空名单分开", async () => {
    const chat = { id: "oc_capture", name: "项目 A", kind: "group" as const };
    const capture = (id: string, sender_type = "user") => capturedRuleMessage(app, chat, {
      message_id: "om_capture", msg_type: "text", content: "消息", create_time: String(Date.now()), sender: { id, sender_type },
    }, "ou_owner");
    expect((await capture("ou_guest")).chat?.users).toBeUndefined();
    await run(app.db, "insert into lark_chat_member_sync(chat_id,checked_at,ok) values(?,?,1)", chat.id, new Date().toISOString());
    expect(await capture("ou_guest")).toMatchObject({ chat: { users: 0 }, sender: { kind: "user", guest: true } });
    for (const user of ["owner", "member"])
      await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", chat.id, user, new Date().toISOString());
    for (const [id, kind] of [["ou_owner", "owner"], ["ou_member", "user"], ["ou_app", "bot"]]) {
      expect((await capture(id, kind === "bot" ? "app" : "user")).sender).toMatchObject({ kind, guest: false });
    }
    expect((await capture("ou_guest")).chat?.users).toBe(2);
  });

  it("访客私聊开关决定是否选档案", async () => {
    await saveRule(app, { name: "私聊答疑", enabled: true, description: "访客私聊时交给值班档案",
      conditions: { field: "chat.kind", op: "equals", value: "p2p" }, actions: [{ type: "guest", spec: "duty" }] });
    const guests = testLarkConfig(app).guests;
    guests.p2p = false;
    expect(await ask("oc_dm", "om_closed", "ou_guest", "p2p")).toBeUndefined();
    guests.p2p = true;
    expect((await ask("oc_dm", "om_dm", "ou_guest", "p2p"))?.input.guestSpec).toBe("duty");
    guests.p2p = false;
  }, 60_000);

  it("按人发进群事件，只有近期回答过或静态绑定的群触发，成员接手后访客仍续自己的会话", async () => {
    const chat = "oc_join";
    const before = await ask(chat, "om_before");
    const relay = await saveRule(app, {
      name: "项目 A 交接", description: "进群后查清问题", enabled: true, trigger: { event: "member-added" },
      conditions: { all: [{ field: "member.kind", op: "equals", value: "user" }, { field: "chat.id", op: "equals", value: chat }] },
      actions: [{ type: "agent", handover: true }],
    });
    await emitMemberAdded(app, "other", chat, "other_event", [{ id: "ou_other", name: "小林" }], async () => "项目 A 答疑");
    await enter(chat, "ou_member", "ou_owner", "ou_guest");
    await enter(chat, "ou_member", "ou_owner", "ou_guest");
    expect(arrivals.filter(e => e.chat?.id === chat)).toMatchObject(["user", "owner", "guest"].map(kind => ({
      member: { kind }, chat: { event: "member-added", users: 2 },
    })));
    const [fired] = await listFirings(app, relay.id);
    const job = await waitForRun(app, fired.results[0].runId!);
    expect(job).toMatchObject({ status: "done", input: { handover: { thread: "new", turns: 1 }, lark: { draft: true } } });
    expect(job.input.task).toContain("值班手册在哪？");
    expect(job.input.task).toContain("值班答疑");
    expect(job.lane).not.toBe(before!.lane);
    const after = await ask(chat, "om_after");
    expect(after).toMatchObject({ lane: before!.lane, input: { guestSpec: "duty" } });
    expect(JSON.parse(String(after!.output.answer))).toMatchObject({ resumed: true, session: JSON.parse(String(before!.output.answer)).session });
    const log = (await auditLog(app)).filter(a => a.action === "lark.member-added" && a.target === chat);
    expect(log).toHaveLength(3);
    expect(JSON.stringify(log)).not.toMatch(/小林|值班手册/);
    await setChatSettings(app, "lark", "oc_static", { guestSpec: "bound" });
    await enter("oc_static", "ou_member");
    expect(arrivals.find(e => e.chat?.id === "oc_static")?.member).toEqual({ kind: "user", name: "小林" });
    await ask("oc_stale", "om_stale");
    await run(app.db, "update audit_events set at=? where action='lark.guest-answer' and target=?", new Date(Date.now() - 8 * 86400_000).toISOString(), "oc_stale");
    for (const id of ["oc_unused", "oc_other", "oc_stale"]) {
      await enter(id, "ou_member");
      expect(arrivals.some(e => e.chat?.id === id)).toBe(false);
    }
  }, 120_000);

  it("关掉规则仍记录进群成员，跳过群名查询、审计和进群事件", async () => {
    const chat = "oc_paused";
    await setChatSettings(app, "lark", chat, { guestSpec: "bound" });
    syncModules({ modules: { disabled: ["rules"] } });
    try {
      await emitMemberAdded(app, "main", chat, "paused", [{ id: "ou_member", name: "小林" }], async () => { throw new Error("查了群名"); });
      expect(await groupUserCount(app, chat)).toBe(1);
      expect((await auditLog(app)).some(a => a.action === "lark.member-added" && a.target === chat)).toBe(false);
      expect(arrivals.some(e => e.chat?.id === chat)).toBe(false);
    } finally { syncModules({}); }
  });

  it("只有选了 open 且有成员在群里才交给主助手", async () => {
    const chat = "oc_open";
    await setChatSettings(app, "lark", chat, { guestSpec: "open" });
    expect((await ask(chat, "om_alone"))?.input.guestSpec).toBe("open");
    await enter(chat, "ou_member");
    expect(await one(app.db, "select 1 from lark_chat_members where chat_id=?", chat)).toBeFalsy();
    expect(await ask(chat, "om_open")).toBeUndefined();
    expect(replies.get("om_open")).toContain("<at id=ou_guest></at>");
    expect(replies.get("om_open")).not.toContain("成员在场时交给主助手");
    await setChatSettings(app, "lark", chat, { guestSpec: "duty" });
    expect((await ask(chat, "om_restricted"))?.input.guestSpec).toBe("duty");
  }, 90_000);

  it("规则选到 open 档案时，放行的主助手运行能查到选档案的规则", async () => {
    const chat = "oc_other_open";
    const rule = await saveRule(app, { name: "项目 A 讨论", enabled: true, description: "让值班成员接手访客提问",
      conditions: { field: "chat.id", op: "equals", value: chat }, actions: [{ type: "guest", spec: "open" }] });
    await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", chat, "member", new Date().toISOString());
    expect(await ask(chat, "om_dynamic")).toBeUndefined();
    expect(replies.get("om_dynamic")).toContain("<at id=ou_guest></at>");
    expect(await one(app.db, "select run_id from run_events where type='status' and json_extract(data,'$.guestRuleId')=?", rule.id)).toBeTruthy();
  }, 60_000);

  it("使用申请在选访客档案前拦下群聊和私聊，通过后只按原访客权限回答原问", async () => {
    const guests = testLarkConfig(app).guests;
    guests.requireApproval = guests.p2p = true;
    const pending = async () => (await listAsks(app, { status: "pending", userId: "owner" })).filter(a => a.handler === "lark-guest-access");
    try {
      const chat = "oc_access";
      await setChatSettings(app, "lark", chat, { guestSpec: "bound" });
      expect(await ask(chat, "om_access")).toBeUndefined();
      expect(replies.get("om_access")).toContain("已发送使用申请");
      expect(await pending()).toHaveLength(1);
      await answerAsk(app, (await pending())[0].id, { by: "owner", approved: true, value: { uses: 2 } });
      await bot.settled();
      expect(replies.get("om_access")).toContain("群里指定的回答者");
      expect((await ask(chat, "om_next"))?.input).toMatchObject({ guestSpec: "bound", fullAccess: false });
      expect(await ask(chat, "om_again")).toBeUndefined();
      expect(await ask("oc_access_dm", "om_dm_apply", "ou_guest", "p2p")).toBeUndefined();
      expect(await pending()).toHaveLength(2);
      await ask(chat, "om_member_access", "ou_member");
      expect(replies.get("om_member_access")).toContain("<at id=ou_member>");
      expect(await pending()).toHaveLength(2);
    } finally {
      guests.requireApproval = guests.p2p = false;
    }
  }, 60_000);

  it("进群时先计入成员，完整名单替换进群记录，名单里本人也算一人", async () => {
    const chatId = "oc_roster";
    await setChatSettings(app, "lark", chatId, { guestSpec: "bound" });
    await persistChatMessages(app, { chatId, spaceId: "personal", name: "项目 A 答疑", messages: [
      { message_id: "om_roster", msg_type: "text", create_time: String(Date.now()), content: '{"text":"项目 A"}', sender: { id: "ou_guest", name: "小王" } },
    ] });
    const sync = async (ids: string[], complete = true) => {
      setChatMemberListerForTests(async chat => chat === chatId ? { ids, complete, via: "bot" } : null);
      await chatMembersChanged(app, chatId);
      await syncChatMembers(app, 100);
      return groupUserCount(app, chatId);
    };
    try {
      expect(await sync([], false)).toBeUndefined();
      await enter(chatId, "ou_owner", "ou_member");
      expect(await groupUserCount(app, chatId)).toBe(2);
      expect(await sync(["ou_owner"])).toBe(1);
      await run(app.db, "insert into lark_cursors(chat_id, chat_mode) values(?, 'group')", chatId);
      expect(await sync([])).toBe(0);
    } finally {
      setChatMemberListerForTests(null);
    }
  });
});

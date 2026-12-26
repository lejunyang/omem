import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { flushRecoveredReplies } from "../../../../src/kernel/agent/session/inbox.ts";
import { setCotSdk } from "../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { one, run } from "../../../../src/core/db.ts";
import { OWNER } from "../../../../src/core/users.ts";
import { setupLarkBot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { botRoster, larkUser, relayMentions, rosterNote, setMainMemberForTests } from "../../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { rememberPerson, resolveMention } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { getInteraction, postedByOmem, recordInteraction, setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

type Sent = { to: string; content: string; id: string };
/** A bot client: records posts; any other SDK call answers with an empty success. */
function fakeClient(name: string, openId: string, sent: Sent[], chats: Set<string>, delivery?: { fail: boolean; patches: string[]; attempts?: any[] }) {
  const post = (to: string, data: { content: string }) => {
    const id = `om_${openId}_${sent.length + 1}`;
    sent.push({ to, content: data.content, id });
    return { code: 0, data: { message_id: id } };
  };
  const overrides: Record<string, (...a: any[]) => Promise<unknown>> = {
    request: async (o: { url: string }) => (o.url.includes("/bot/v3/info") ? { bot: { open_id: openId, app_name: name } } : { code: 1, msg: "unsupported in test" }),
    "im.message.reply": async ({ path, data }: any) => {
      delivery?.attempts?.push({ path, data });
      if (delivery?.fail && !data.content.includes("思考气泡暂不可用")) throw new Error("Client network socket disconnected before secure TLS connection was established");
      const result = post(path.message_id, data);
      if (data.reply_in_thread && path.message_id.startsWith("om_mode_"))
        Object.assign(result.data, { chat_id: "oc_team", thread_id: "omt_" + path.message_id });
      return result;
    },
    "im.message.patch": async ({ data }: any) => {
      if (delivery?.fail && !data.content.includes("结果暂未送达")) throw new Error("Client network socket disconnected before secure TLS connection was established");
      delivery?.patches.push(data.content);
      return { code: 0 };
    },
    "im.message.create": async ({ data }: any) => post(data.receive_id, data),
    "im.messageReaction.create": async () => ({ code: 0, data: { reaction_id: "r1" } }),
    "im.chat.get": async ({ path }: any) => (chats.has(path.chat_id) ? { code: 0, data: { name: "项目群" } } : { code: 232011, msg: "not in chat" }),
  };
  const make = (path: string): any =>
    new Proxy(function () {}, {
      get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : make(path ? `${path}.${k}` : k)),
      apply: (_t, _this, args) => (overrides[path] ?? (async () => ({ code: 0, data: {} })))(...args),
    });
  return make("");
}

const event = (o: { id: string; chat?: string; text: string; sender?: string; userId?: string; mentions?: { key: string; name: string; open_id: string }[] }) => ({
  sender: { sender_type: "user", sender_id: { open_id: o.sender ?? "ou_owner_in_rev", ...(o.userId ? { user_id: o.userId } : {}) } },
  message: {
    message_id: o.id, chat_id: o.chat ?? "oc_team", chat_type: "group", message_type: "text", content: JSON.stringify({ text: o.text }), create_time: String(Date.now()),
    mentions: (o.mentions ?? []).map((m) => ({ key: m.key, name: m.name, id: { open_id: m.open_id } })),
  },
});

describe("several Feishu bots, the same abilities, each its own profile", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-bots-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      lark: { ownerOpenId: "ou_owner", appId: "cli_main", bots: [{ id: "reviewer-bot", appId: "cli_rev", agent: "code-checker", ownerOpenId: "ou_owner_in_rev" }], botRelay: 1 },
      agents: { default: "fake", profiles: [{ ...fake("fake", { FAKE_MODE: "thread" }), model: "m2", effort: "low" }] },
      sessions: { mergeMs: 0 },
    }),
  );
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  saveAgentSpec(app, { name: "code-checker", description: "代码检查员：看改动有没有问题", prompt: "只看代码。" }, "user");
  const mainSent: Sent[] = [];
  const botSent: Sent[] = [];
  const mainChats = new Set(["oc_team"]);
  await run(app.db, "insert into kv(key,value) values('lark_bot_name','小助手')");
  const main = await setupLarkBot(app, "main", fakeClient("小助手", "ou_main", mainSent, mainChats));
  const rev = await setupLarkBot(app, "reviewer-bot", fakeClient("检查员", "ou_rev", botSent, new Set(["oc_team", "oc_solo"])));
  afterAll(async () => {
    setLarkBotClient("reviewer-bot", null);
    setLarkBotClient("main", null);
    await releaseAll();
    await server.close();
  });
  const send = async (h: typeof rev, e: ReturnType<typeof event>) => {
    await h.message(e);
    await h.settled();
  };

  it("knows the other bots and how to hand over", async () => {
    expect((await botRoster(app)).map((r) => r.name)).toEqual(["小助手", "检查员"]);
    const note = await rosterNote(app, "reviewer-bot");
    expect(note).toContain("你是「检查员」");
    expect(note).toContain("「小助手」：主助手");
    expect(note).toContain("Agent 档案 code-checker：代码检查员");
  });

  it("answers an @ through its own app as its profile, and hands an @ of another bot on", async () => {
    setMainMemberForTests("oc_team", true);
    await send(rev, event({
      id: "om_1", text: "@_user_1 看看这次改动，再请 @_user_2 排一下上线时间",
      mentions: [{ key: "@_user_1", name: "检查员", open_id: "ou_rev" }, { key: "@_user_2", name: "小助手", open_id: "ou_main_in_rev" }],
    }));
    const conv = await one<{ channel: string; spec: string | null }>(app.db, "select channel, json_extract(settings,'$.spec') spec from conversations where channel = 'lark:reviewer-bot'");
    expect(conv).toMatchObject({ spec: "code-checker" });
    const answer = botSent.find((s) => s.to === "om_1" && s.content.includes("代码检查员"));
    expect(answer).toBeTruthy();
    const r = (await one<{ id: string }>(app.db, "select run_id id from lark_sent where message_id = ?", answer!.id))!;
    expect(answer!.content).toContain(`id ${r.id} · fake · m2 · low`);
    // It learned the main bot's id in its own app and @-ed it for real.
    expect(answer!.content).toContain("<at id=ou_main_in_rev></at>");
    expect(postedByOmem(answer!.id)).toBe(true);
    // The main bot is in this chat: it keeps the chat's records, not this one.
    expect(await one(app.db, "select 1 from lark_messages where message_id = 'om_1'")).toBeUndefined();
    // The main bot took the hand-off: it answered under the reviewer's post, through its own app.
    await expect.poll(() => mainSent.some((s) => s.to === answer!.id), { timeout: 15_000 }).toBe(true);
    expect(await one(app.db, "select 1 from conversations where channel = 'lark' and external_id = 'oc_team'")).toBeTruthy();
    // Hand-offs in a row are bounded (lark.botRelay = 1) until a person speaks.
    expect(await relayMentions(app, "reviewer-bot", { chatId: "oc_team", messageId: "om_x", text: "@小助手 还有一件事" })).toEqual([]);
  });

  it("keeps the records of a chat the main bot is not in", async () => {
    setMainMemberForTests("oc_solo", false);
    await send(rev, event({ id: "om_solo", chat: "oc_solo", text: "今天发布" }));
    expect(await one(app.db, "select 1 from lark_messages where message_id = 'om_solo'")).toBeTruthy();
    expect(botSent.some((s) => s.to === "om_solo")).toBe(false);
  });

  it("speaks with ids of its own app: people by user_id, the owner by its open_id there", async () => {
    await rememberPerson(app, { botOpenId: "ou_wang_main", name: "小王" });
    await rememberPerson(app, { botOpenId: "ou_li_main", userId: "u_li", name: "小李" });
    await withBot("reviewer-bot", async () => {
      expect(await resolveMention(app, "小李")).toMatchObject({ userId: "u_li" });
      await expect(resolveMention(app, "小王")).rejects.toThrow();
      // A card it posts is updated and answered through it.
      const id = await recordInteraction(app, { messageId: "om_card", chatId: "oc_team", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: {} });
      expect((await getInteraction(app, id))!.bot).toBe("reviewer-bot");
    });
    expect(await resolveMention(app, "小王")).toMatchObject({ userId: "ou_wang_main" });
    expect(await larkUser(app, { open_id: "ou_owner_in_rev" }, "reviewer-bot")).toBe(OWNER);
    expect(await larkUser(app, { open_id: "ou_owner_in_rev" }, "main")).toBeNull();
  });

  it("ignores messages that do not @ it and people it cannot place", async () => {
    const before = botSent.length;
    await send(rev, event({ id: "om_2", text: "随便聊聊" }));
    await send(rev, event({ id: "om_3", text: "@_user_1 你好", sender: "ou_stranger", mentions: [{ key: "@_user_1", name: "检查员", open_id: "ou_rev" }] }));
    expect(botSent.length).toBe(before);
    void main;
  });

  it("retries a failed Feishu delivery on its progress card without rerunning the completed AI", async () => {
    setCotSdk(null);
    const delivery = { fail: true, patches: [] as string[] };
    const sent: Sent[] = [];
    setLarkBotClient("main", fakeClient("小助手", "ou_main", sent, mainChats, delivery), "ou_main", "小助手");
    try {
      await send(main, event({ id: "om_network", sender: "ou_owner", text: "@_user_1 核对项目 A", mentions: [{ key: "@_user_1", name: "小助手", open_id: "ou_main" }] }));
      expect(sent).toHaveLength(1);
      const progress = sent[0];
      const r = (await one<{ id: string; status: string; error: string | null }>(app.db, "select id,status,error from runs where id = (select run_id from lark_sent where message_id = ?)", progress.id))!;
      expect(r).toMatchObject({ status: "done", error: null });
      expect(delivery.patches[0]).toContain("结果暂未送达");
      expect(delivery.patches[0]).toContain(r.id);
      expect(await one(app.db, "select 1 from kv where key glob 'recovered-reply:*'")).toBeTruthy();
      await flushRecoveredReplies(app);
      expect(await one(app.db, "select 1 from kv where key glob 'recovered-reply:*'")).toBeTruthy();
      delivery.fail = false;
      await flushRecoveredReplies(app);
      await flushRecoveredReplies(app);
      expect(await one(app.db, "select 1 from kv where key glob 'recovered-reply:*'")).toBeUndefined();
      expect(delivery.patches.at(-1)).toContain("核对项目 A");
      expect(sent).toHaveLength(1);
      expect((await one<{ n: number }>(app.db, "select count(*) n from messages where role = 'assistant' and run_id = ?", r.id))?.n).toBe(1);
      expect((await one<{ purpose: string }>(app.db, "select purpose from lark_sent where message_id = ?", progress.id))?.purpose).toBe("answer");
    } finally {
      setLarkBotClient("main", fakeClient("小助手", "ou_main", mainSent, mainChats), "ou_main", "小助手");
    }
  });

  it("keeps the original reply anchor and UUID when retrying without a progress card", async () => {
    const previous = app.config.agents.progress.thinking;
    app.config.agents.progress.thinking = "off";
    const delivery = { fail: true, patches: [] as string[], attempts: [] as any[] };
    const sent: Sent[] = [];
    setLarkBotClient("main", fakeClient("小助手", "ou_main", sent, mainChats, delivery), "ou_main", "小助手");
    try {
      await send(main, event({ id: "om_network_plain", sender: "ou_owner", text: "@_user_1 核对项目 B", mentions: [{ key: "@_user_1", name: "小助手", open_id: "ou_main" }] }));
      expect(sent).toHaveLength(0);
      const first = delivery.attempts[0];
      expect(first.data.uuid).toMatch(/^reply-r/);
      // Another turn may have moved the conversation's last message before connectivity returns.
      const row = (await one<{ value: string }>(app.db, "select value from kv where key glob 'recovered-reply:*'"))!;
      await run(app.db, "update conversations set settings = json_set(settings, '$.lastMessageId', 'om_later', '$.lastTopicId', 'omt_later') where id = ?", JSON.parse(row.value).threadId);
      delivery.fail = false;
      await flushRecoveredReplies(app);
      expect(sent).toHaveLength(1);
      expect(delivery.attempts[1].path).toEqual(first.path);
      expect(delivery.attempts[1].data.uuid).toBe(first.data.uuid);
      expect(delivery.attempts[1].data.reply_in_thread).toBe(false);
      expect(await one(app.db, "select 1 from kv where key glob 'recovered-reply:*'")).toBeUndefined();
    } finally {
      app.config.agents.progress.thinking = previous;
      setLarkBotClient("main", fakeClient("小助手", "ou_main", mainSent, mainChats), "ou_main", "小助手");
    }
  });

  it("answers in a topic opened from the message when the chat is set to /mode 话题, and keeps command receipts in the chat", async () => {
    const previous = app.config.agents.progress.thinking;
    app.config.agents.progress.thinking = "off";
    const delivery = { fail: false, patches: [] as string[], attempts: [] as any[] };
    const sent: Sent[] = [];
    setLarkBotClient("main", fakeClient("小助手", "ou_main", sent, mainChats, delivery), "ou_main", "小助手");
    const at = [{ key: "@_user_1", name: "小助手", open_id: "ou_main" }];
    try {
      await send(main, event({ id: "om_mode_set", sender: "ou_owner", text: "@_user_1 /mode 话题", mentions: at }));
      expect(delivery.attempts.at(-1)).toMatchObject({ path: { message_id: "om_mode_set" }, data: { reply_in_thread: false } });
      await send(main, event({ id: "om_mode_ask", sender: "ou_owner", text: "@_user_1 核对项目 C", mentions: at }));
      const answer = delivery.attempts.find((a) => a.path.message_id === "om_mode_ask");
      expect(answer?.data.reply_in_thread).toBe(true);
      const conversation = async (externalId: string) => (await one<{ id: string }>(app.db,
        "select id from conversations where external_id = ? and channel = 'lark' and status = 'active'", externalId))?.id;
      const first = await conversation("oc_team#omt_om_mode_ask");
      expect(first).toBeTruthy();
      expect(first).not.toBe(await conversation("oc_team"));
      await send(main, event({ id: "om_mode_second", sender: "ou_owner", text: "@_user_1 核对另一个项目", mentions: at }));
      const second = await conversation("oc_team#omt_om_mode_second");
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      const follow = event({ id: "om_follow", sender: "ou_owner", text: "@_user_1 接着查项目 C", mentions: at });
      Object.assign(follow.message, { thread_id: "omt_om_mode_ask", root_id: "om_mode_ask" });
      await send(main, follow);
      expect(await one(app.db, "select conversation_id from messages where json_extract(meta, '$.externalId') = ?", "om_follow")).toMatchObject({ conversation_id: first });
      await send(main, event({ id: "om_mode_back", sender: "ou_owner", text: "@_user_1 /mode 平铺", mentions: at }));
      await send(main, event({ id: "om_mode_flat", sender: "ou_owner", text: "@_user_1 核对项目 D", mentions: at }));
      expect(delivery.attempts.find((a) => a.path.message_id === "om_mode_flat")?.data.reply_in_thread).toBe(false);
    } finally {
      app.config.agents.progress.thinking = previous;
      setLarkBotClient("main", fakeClient("小助手", "ou_main", mainSent, mainChats), "ou_main", "小助手");
    }
  }, 60_000);
});

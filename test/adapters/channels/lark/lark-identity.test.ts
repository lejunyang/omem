import { afterEach, describe, expect, it, vi } from "vitest";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { contextLines } from "../../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { readChatHistory } from "../../../../src/adapters/channels/lark/bot/lark-bot-history.ts";
import { claimLarkSender } from "../../../../src/adapters/channels/lark/identity/lark-identity.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { rememberPerson } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, resolveIdentity } from "../../../../src/core/users.ts";
import { sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const CLI = "ou_" + "1".repeat(32);
const BOT = "ou_" + "2".repeat(32);
const OTHER = "ou_" + "3".repeat(32);

/** The bot's directory: its open_ids → person, emails → user_id; a chat's messages for im.message.list. */
function fakeBot(opts: { people?: Record<string, { name: string; email?: string; user_id?: string }>; ids?: Record<string, string>; messages?: any[]; calls?: string[] }) {
  const calls = opts.calls ?? [];
  const client = {
    contact: {
      user: {
        get: async ({ path }: any) => (calls.push(`get ${path.user_id}`), { code: 0, data: { user: opts.people?.[path.user_id] ? { ...opts.people[path.user_id], enterprise_email: opts.people[path.user_id].email } : undefined } }),
        batchGetId: async ({ data }: any) => (calls.push(`ids ${data.emails.join(",")}`), { code: 0, data: { user_list: data.emails.map((e: string) => ({ email: e, user_id: opts.ids?.[e] })) } }),
      },
    },
    im: {
      message: {
        list: async ({ params }: any) => (calls.push(`list ${params.container_id_type} ${params.container_id}`), { code: 0, data: { items: [...(opts.messages ?? [])].reverse(), has_more: false } }),
      },
    },
  };
  return { client, calls };
}

afterEach(() => { setLarkBotClient("main", null); setLarkCliForTests(null); vi.useRealTimers(); });

describe("one person across the two Feishu apps", () => {
  it("merges lark-cli's row (email) and the bot's row (open_id, user_id) once a fact ties them", async () => {
    const app = await testApp();
    await rememberPerson(app, { cliOpenId: CLI, name: "小王", email: "wang@example.com" });
    await rememberPerson(app, { botOpenId: BOT, userId: "u_wang", name: "小王" });
    expect(await all(app.db, "select * from lark_people")).toHaveLength(2);
    // The bot reads the email: one row with both open_ids.
    await rememberPerson(app, { botOpenId: BOT, email: "Wang@Example.com", name: "小王" });
    expect(await all(app.db, "select email, cli_open_id, bot_open_id, user_id from lark_people")).toEqual([{ email: "wang@example.com", cli_open_id: CLI, bot_open_id: BOT, user_id: "u_wang" }]);
  });

  it("keeps rows that contradict each other apart", async () => {
    const app = await testApp();
    await rememberPerson(app, { cliOpenId: CLI, email: "a@example.com", name: "小李" });
    await rememberPerson(app, { botOpenId: BOT, email: "b@example.com", name: "小李" });
    await rememberPerson(app, { botOpenId: BOT, cliOpenId: CLI, name: "小李" });
    expect(await all(app.db, "select email from lark_people order by email")).toEqual([{ email: "a@example.com" }, { email: "b@example.com" }]);
  });
});

describe("an account added by email or name takes the bot's open_id on first use", () => {
  it("by the directory email", async () => {
    const app = await testApp();
    const u = await createUser(app, { name: "小王", email: "wang@example.com" });
    const { client } = fakeBot({ people: { [BOT]: { name: "小王", email: "wang@example.com", user_id: "u_wang" } } });
    expect(await claimLarkSender(app, client, { openId: BOT })).toBe(u.id);
    expect(await resolveIdentity(app, "lark", BOT)).toBe(u.id);
    expect((await one<{ action: string }>(app.db, "select action from audit_events where target = ?", u.id))?.action).toBe("lark.identity.claim");
  });

  it("by the user_id the account's email has, when the bot cannot read emails", async () => {
    const app = await testApp();
    const u = await createUser(app, { name: "小王", email: "wang@example.com" });
    const { client } = fakeBot({ people: { [BOT]: { name: "小王", user_id: "u_wang" } }, ids: { "wang@example.com": "u_wang" } });
    expect(await claimLarkSender(app, client, { openId: BOT, userId: "u_wang" })).toBe(u.id);
  });

  it("by name for an account without an email, only when one account has it", async () => {
    const app = await testApp();
    const u = await createUser(app, { name: "小张" });
    const { client } = fakeBot({ people: { [BOT]: { name: "小张" } } });
    expect(await claimLarkSender(app, client, { openId: BOT, name: "小张" })).toBe(u.id);
    await createUser(app, { name: "小赵" }); await createUser(app, { name: "小赵" });
    const two = fakeBot({ people: { [OTHER]: { name: "小赵" } } });
    expect(await claimLarkSender(app, two.client, { openId: OTHER, name: "小赵" })).toBeNull();
    expect(await resolveIdentity(app, "lark", OTHER)).toBeNull();
  });

  it("by the same message read through the owner's Feishu, when the bot cannot read the person", async () => {
    const app = await testApp();
    const u = await createUser(app, { name: "小王", email: "wang@example.com" });
    const chat = "oc_" + "a".repeat(32);
    const cli: string[][] = [];
    setLarkCliForTests(async (args) => {
      cli.push(args);
      if (args.includes("+messages-mget")) return { data: { messages: [{ message_id: "om_1", chat_id: chat, sender: { id: CLI, id_type: "open_id", sender_type: "user" } }] } };
      if (args.includes("+search-user")) return { data: { users: [{ open_id: CLI, localized_name: "小王", enterprise_email: "wang@example.com" }] } };
      return {};
    });
    // Outside the bot's contact range: the directory read fails and the email has no user_id for the bot.
    const { client } = fakeBot({ people: {}, ids: {} });
    expect(await claimLarkSender(app, client, { openId: BOT, userId: "u_wang", name: "小王", message: { id: "om_1", chatId: chat } })).toBe(u.id);
    expect(await all(app.db, "select email, cli_open_id, bot_open_id, user_id from lark_people")).toEqual([{ email: "wang@example.com", cli_open_id: CLI, bot_open_id: BOT, user_id: "u_wang" }]);
    expect((await one<{ detail: string }>(app.db, "select detail from audit_events where action = 'lark.identity.claim'"))?.detail).toContain('"by":"message"');
    expect(cli[0]).toContain("om_1");
  });

  it("not by a message from another chat or from a bot", async () => {
    const app = await testApp();
    await createUser(app, { name: "小王", email: "wang@example.com" });
    const chat = "oc_" + "a".repeat(32);
    for (const message of [
      { message_id: "om_1", chat_id: "oc_" + "b".repeat(32), sender: { id: CLI, id_type: "open_id", sender_type: "user" } },
      { message_id: "om_1", chat_id: chat, sender: { id: "cli_x", id_type: "app_id", sender_type: "app" } },
    ]) {
      setLarkCliForTests(async (args) => args.includes("+messages-mget") ? { data: { messages: [message] } } : { data: { users: [{ open_id: CLI, enterprise_email: "wang@example.com" }] } });
      const { client } = fakeBot({ people: {} });
      await run(app.db, "delete from kv");
      expect(await claimLarkSender(app, client, { openId: BOT, name: "小王", message: { id: "om_1", chatId: chat } })).toBeNull();
    }
  });

  it("a real guest is looked up once until the accounts change", async () => {
    const app = await testApp();
    const calls: string[] = [];
    const { client } = fakeBot({ people: { [BOT]: { name: "访客" } }, calls });
    expect(await claimLarkSender(app, client, { openId: BOT })).toBeNull();
    expect(await claimLarkSender(app, client, { openId: BOT })).toBeNull();
    expect(calls.filter((c) => c.startsWith("get"))).toHaveLength(1);
    const u = await createUser(app, { name: "访客" });
    expect(await claimLarkSender(app, client, { openId: BOT })).toBe(u.id);
  });

  it("a miss is looked at again a day later even when no account changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const app = await testApp();
    const calls: string[] = [];
    const { client } = fakeBot({ people: { [BOT]: { name: "访客" } }, calls });
    expect(await claimLarkSender(app, client, { openId: BOT })).toBeNull();
    vi.setSystemTime(Date.now() + 25 * 3600_000);
    expect(await claimLarkSender(app, client, { openId: BOT })).toBeNull();
    expect(calls.filter((c) => c.startsWith("get"))).toHaveLength(2);
  });
});

describe("context before a mention", () => {
  const lines = [
    "[2026-01-01 10:00 · 话题 omt_a] 小王: 退款失败了，订单 123 (om_1)",
    ...Array.from({ length: 20 }, (_, i) => `[2026-01-01 11:${String(i).padStart(2, "0")}] 小李: 别的事 ${i} (om_x${i})`),
    "[2026-01-01 12:00 · 话题 omt_a] 小王: 看下这个 (om_2)",
  ];
  it("keeps the topic's first message and the chat's latest lines; only an isolated topic sees just its own", () => {
    const open = contextLines(lines, "omt_a", false);
    expect(open[0]).toContain("退款失败了");
    expect(open.some((l) => l.includes("别的事 19"))).toBe(true);
    expect(contextLines(lines, "omt_a", true)).toEqual([lines[0], lines.at(-1)]);
  });
});

describe("the bot reads earlier messages itself", () => {
  const message = (id: string, text: string, thread?: string) => ({ message_id: id, msg_type: "text", create_time: String(Date.parse("2026-01-01T10:00:00Z") + Number(id.slice(3)) * 60000), thread_id: thread, sender: { id: BOT, sender_type: "user" }, body: { content: JSON.stringify({ text }) } });
  it("a member's run reads its own chat kept under the owner's personal space, without src references", async () => {
    const app = await testApp();
    await createUser(app, { id: "xiaolin", name: "小林" });
    const chat = "oc_" + "d".repeat(32);
    await upsertSource(app, { spaceId: "personal", uri: `lark:${chat}`, title: "示例群", kind: "chat", text: "" });
    const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: chat, title: "示例群" });
    const { client } = fakeBot({ messages: [message("om_1", "用户反馈挂不上组件，截图见上")] });
    setLarkBotClient("main", client as never);
    const r = await createRun(app, { userId: "xiaolin", kind: "ask", spaceId: "personal-xiaolin", title: "成员", input: { conversationId: thread.id } });
    const ctx = (await toolContextForToken(app, issueToolToken({ runId: r.id, spaceId: "personal-xiaolin", spaces: ["personal-xiaolin"], tools: null, actor: "agent", userId: "xiaolin" })))!;
    const out = await callTool(ctx, "lark_chat_history", {});
    expect(out.isError).toBeFalsy();
    expect(out.text).toContain("用户反馈挂不上组件");
    expect(out.text).not.toContain("src:");
    expect((await callTool(ctx, "lark_chat_history", { chat_id: "oc_" + "e".repeat(32) })).isError).toBe(true);
  });

  it("says plainly that the bot is not in the chat when Feishu answers 400", async () => {
    const app = await testApp();
    const err = Object.assign(new Error("Request failed with status code 400"), { response: { data: { code: 230002, msg: "Bot/User can NOT be out of the chat." } } });
    const client = { im: { message: { list: async () => { throw err; } } } };
    await expect(readChatHistory(app, client, { chatId: "oc_" + "f".repeat(32) })).rejects.toThrow(/机器人不在这个群里/);
  });

  it("records them in the chat's source with citable lines", async () => {
    const app = await testApp();
    await rememberPerson(app, { botOpenId: BOT, name: "小王" });
    const { client, calls } = fakeBot({ messages: [message("om_1", "退款失败了，订单 123", "omt_a"), message("om_2", "看下这个", "omt_a")] });
    const page = await readChatHistory(app, client, { chatId: "oc_" + "a".repeat(32), topicId: "omt_a", chatName: "示例群" });
    expect(calls).toEqual([`list thread omt_a`]);
    expect(page.lines.map((l) => l.line)).toEqual([1, 2]);
    expect(await sourceText(app, page.sourceId!)).toContain("小王: 退款失败了，订单 123");
  });

  it("a guest run reads only the chat it was asked in, within the spaces it may read", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
    const chat = "oc_" + "b".repeat(32);
    await upsertSource(app, { spaceId: "shop", uri: `lark:${chat}`, title: "示例群", kind: "chat", text: "" });
    const { client } = fakeBot({ messages: [message("om_1", "退款失败了")] });
    setLarkBotClient("main", client as never);
    const r = await createRun(app, { userId: "owner", kind: "guest", spaceId: "shop", title: "访客", input: { chatId: chat, spaces: ["shop"] } });
    const ctx = (await toolContextForToken(app, issueToolToken({ runId: r.id, spaceId: "shop", spaces: ["shop"], tools: null, actor: "agent", userId: "owner" })))!;
    const out = await callTool(ctx, "lark_chat_history", {});
    expect(out.isError).toBeFalsy();
    expect(JSON.stringify(out)).toContain("退款失败了");
    expect((await callTool(ctx, "lark_chat_history", { chat_id: "oc_" + "c".repeat(32) })).isError).toBe(true);
  });
});

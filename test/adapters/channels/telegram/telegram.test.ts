import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { deliverToThread } from "../../../../src/kernel/agent/session/inbox.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { channelOf } from "../../../../src/kernel/channels/registry.ts";
import { setTelegramFetch, type TgUpdate } from "../../../../src/adapters/channels/telegram/api.ts";
import { startTelegram } from "../../../../src/adapters/channels/telegram/telegram.ts";
import { readyHome } from "../../../helpers.ts";

// A fake Bot API in front of telegram/api.ts: updates are queued by the test, every request is recorded.
type Call = { method: string; body: Record<string, any> };
const calls: Call[] = [];
const queue: TgUpdate[] = [];
let nextUpdate = 1;
let nextMessage = 500;
setTelegramFetch((async (url: string | URL, init?: RequestInit) => {
  const method = String(url).split("/").at(-1)!;
  const body = JSON.parse(String(init?.body ?? "{}"));
  if (method !== "getUpdates") calls.push({ method, body });
  const reply = (result: unknown) => new Response(JSON.stringify({ ok: true, result }));
  if (method === "getMe") return reply({ id: 9, username: "omem_test_bot" });
  if (method === "getUpdates") {
    if (!queue.length) await new Promise((r) => setTimeout(r, 15));
    return reply(queue.splice(0));
  }
  if (method === "sendMessage") return reply({ message_id: nextMessage++, chat: { id: Number(body.chat_id) } });
  return reply(true);
}) as typeof fetch);

const push = (u: Omit<TgUpdate, "update_id">) => queue.push({ update_id: nextUpdate++, ...u });
const message = (from: number, text: string, chat: { id: number; type: string } = { id: from, type: "private" }, extra: Record<string, unknown> = {}) =>
  push({ message: { message_id: nextMessage++, chat, from: { id: from, first_name: "小王" }, text, ...extra } });
const sent = (chatId: string | number) => calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === String(chatId));
async function until<T>(get: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error("等不到");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 60));

describe("Telegram 渠道", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-telegram-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
    sessions: { mergeMs: 0 },
    telegram: { ownerChatId: "1001" },
  }));
  process.env.OMEM_TELEGRAM_TOKEN = "123:TEST";
  const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
  await startTelegram(app);
  const inst = channelOf(app, "telegram")!;
  afterAll(async () => { await inst.stop?.(); setTelegramFetch(null); releaseAll(); await server.close(); });
  beforeEach(() => { calls.length = 0; });

  it("本人私聊：回答发回私聊，先发“正在输入”；新会话建在 telegram.defaultSpace 指定的项目空间", async () => {
    const space = createSpace(app, { name: "项目 A" });
    app.config.telegram.defaultSpace = space.id;
    message(1001, "项目 A 进展");
    const reply = await until(() => sent(1001)[0]);
    expect(JSON.parse(reply.body.text).msgs).toEqual(["项目 A 进展"]);
    expect(calls.find((c) => c.method === "sendChatAction")?.body).toMatchObject({ chat_id: "1001", action: "typing" });
    expect(one(app.db, "select space_id from conversations where channel='telegram' and external_id='1001'")).toEqual({ space_id: space.id });
    app.config.telegram.defaultSpace = "personal";
  }, 60_000);

  it("认人：绑了 telegram 的成员能对话；不认识的人和群里没点名的消息不开运行", async () => {
    const member = createUser(app, { name: "小王" });
    linkIdentity(app, member.id, "telegram", "2002");
    message(2002, "帮我看看项目 A");
    await until(() => sent(2002)[0]);
    expect(one<{ user_id: string }>(app.db, "select user_id from conversations where channel='telegram' and external_id='2002'")?.user_id).toBe(member.id);
    const runs = one<{ n: number }>(app.db, "select count(*) n from runs")!.n;
    message(3003, "你好");
    message(1001, "群里随便聊聊", { id: -100, type: "supergroup" });
    await settle();
    expect(sent(3003)).toEqual([]);
    expect(sent(-100)).toEqual([]);
    expect(one<{ n: number }>(app.db, "select count(*) n from runs")!.n).toBe(runs);
  }, 60_000);

  it("没绑主人：陌生人的私聊回绑定提示，群里不回", async () => {
    app.config.telegram.ownerChatId = undefined;
    try {
      message(4004, "你好");
      message(4004, "@omem_test_bot 你好", { id: -200, type: "group" });
      const hint = await until(() => sent(4004)[0]);
      expect(hint.body.text).toBe("这个机器人还没有绑定主人。请在 omem 配置中设置 telegram.ownerChatId 为 4004，然后重启服务。");
      await settle();
      expect(sent(-200)).toEqual([]);
    } finally { app.config.telegram.ownerChatId = "1001"; }
  });

  it("话题：论坛话题里点名机器人，回答回到同一个话题；会话补发也进这个话题；普通回复串不当话题", async () => {
    const forum = { id: -300, type: "supergroup", is_forum: true };
    message(1001, "@omem_test_bot 话题里的问题", forum, { message_thread_id: 77, is_topic_message: true });
    const reply = await until(() => sent(-300)[0]);
    expect(reply.body).toMatchObject({ chat_id: "-300", message_thread_id: 77 });
    expect(JSON.parse(reply.body.text).msgs).toEqual(["话题里的问题"]);
    const thread = one<{ id: string; key: string }>(app.db, "select id, external_id key from conversations where channel='telegram' and external_id like '-300%'")!;
    expect(thread.key).toBe("-300#77");
    await deliverToThread(app, thread.id, "后续结果");
    expect(sent(-300).at(-1)!.body).toMatchObject({ text: "后续结果", message_thread_id: 77 });
    message(1001, "@omem_test_bot 不在话题里", { id: -400, type: "supergroup" }, { message_thread_id: 12 });
    const plain = await until(() => sent(-400)[0]);
    expect(plain.body.message_thread_id).toBeUndefined();
  }, 60_000);

  it("通知：发到本人私聊；replaces 改原消息不另发；静默的新通知不发", async () => {
    const first = notify(app, { title: "等你决定", body: "项目 A 的方案", urgency: "urgent" });
    await until(() => sent(1001).find((c) => c.body.text === "等你决定\n项目 A 的方案"));
    const kept = (id: string) => JSON.parse(one<{ context: string }>(app.db, "select context from notifications where id=?", id)!.context) as { telegramChat?: string; telegramMessage?: string };
    const messageId = await until(() => kept(first.id).telegramMessage);
    expect(kept(first.id).telegramChat).toBe("1001");
    notify(app, { title: "已决定", body: "用方案 A", urgency: "silent", replaces: first.id });
    const edit = await until(() => calls.find((c) => c.method === "editMessageText"));
    expect(edit.body).toMatchObject({ chat_id: "1001", message_id: Number(messageId), text: "已决定\n用方案 A" });
    const second = notify(app, { title: "又变了", body: "改用方案 B", urgency: "urgent", replaces: first.id });
    await until(() => calls.filter((c) => c.method === "editMessageText").length === 2);
    expect(calls.filter((c) => c.method === "editMessageText")[1].body).toMatchObject({ message_id: Number(messageId), text: "又变了\n改用方案 B" });
    expect(sent(1001)).toHaveLength(1);
    expect(await until(() => kept(second.id).telegramMessage)).toBe(messageId);
    notify(app, { title: "只在网页上", urgency: "silent" });
    await settle();
    expect(sent(1001)).toHaveLength(1);
  });
});

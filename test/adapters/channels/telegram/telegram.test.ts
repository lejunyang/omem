import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, linkIdentity, unlinkIdentity } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { deliverToThread } from "../../../../src/kernel/agent/session/inbox.ts";
import { stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { cancelAsk, createAsk, describeAnswer, getAsk, reviseAsk } from "../../../../src/kernel/asks/asks.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { channelOf } from "../../../../src/kernel/channels/registry.ts";
import { setTelegramFetch, TG_MAX, type TgMessage, type TgUpdate } from "../../../../src/adapters/channels/telegram/api.ts";
import { inbound } from "../../../../src/adapters/channels/telegram/bot.ts";
import { keepNoticeRefs } from "../../../../src/adapters/channels/telegram/refs.ts";
import { startTelegram } from "../../../../src/adapters/channels/telegram/telegram.ts";
import { readyHome, rested } from "../../../helpers.ts";

// A fake Bot API in front of telegram/api.ts: updates are queued by the test, every request is recorded.
type Call = { method: string; body: Record<string, any> };
const calls: Call[] = [];
const queue: TgUpdate[] = [];
let nextUpdate = 1;
let nextMessage = 500;
/** deleteMessage refuses, as it does for messages older than 48 hours. */
let failDelete = false;
/** Marking a message out of date fails too (say the network drops). */
let failMark = false;
let editError: { id: string; description: string } | undefined;
/** Pause one request after it has left the bot, before Telegram applies its edit. */
let pause: { method: string; started: boolean; resume: Promise<void>; release: () => void } | undefined;
const applied: string[] = [];
function delayOne(method: string) {
  let release!: () => void;
  const resume = new Promise<void>((resolve) => { release = resolve; });
  pause = { method, started: false, resume, release };
  return pause;
}
const STALE = "（这条通知已有新状态，这里是旧内容）";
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
  if (pause?.method === method && !pause.started) {
    pause.started = true;
    await pause.resume;
  }
  if (method === "sendMessage") return reply({ message_id: nextMessage++, chat: { id: Number(body.chat_id) } });
  if (method === "deleteMessage" && failDelete) return new Response(JSON.stringify({ ok: false, description: "Bad Request: message can't be deleted" }));
  if (method === "editMessageText" && editError && String(body.message_id) === editError.id) return new Response(JSON.stringify({ ok: false, description: editError.description }));
  if (method === "editMessageText" && failMark && body.text === STALE) return new Response(JSON.stringify({ ok: false, description: "Bad Request: message can't be edited" }));
  if (method === "editMessageText") applied.push(body.text);
  return reply(true);
}) as typeof fetch);

const push = (u: Omit<TgUpdate, "update_id">) => queue.push({ update_id: nextUpdate++, ...u });
const message = (from: number, text: string, chat: { id: number; type: string } = { id: from, type: "private" }, extra: Record<string, unknown> = {}) =>
  push({ message: { message_id: nextMessage++, chat, from: { id: from, first_name: "小王" }, text, ...extra } });
const sent = (chatId: string | number) => calls.filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === String(chatId));
async function until<T>(get: () => T | undefined | false | Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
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
  vi.stubEnv("OMEM_TELEGRAM_TOKEN", "123:TEST");
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  await startTelegram(app);
  const inst = channelOf(app, "telegram")!;
  afterAll(async () => {
    await inst.stop?.();
    stopWorker();
    await releaseAll();
    await server.close();
    await rested();
    app.db.close();
    setTelegramFetch(null);
    vi.unstubAllEnvs();
  });
  beforeEach(() => { calls.length = applied.length = 0; });

  it("本人私聊：回答发回私聊，先发“正在输入”；新会话建在 telegram.defaultSpace 指定的项目空间", async () => {
    const space = await createSpace(app, { name: "项目 A" });
    app.config.telegram.defaultSpace = space.id;
    message(1001, "项目 A 进展");
    const reply = await until(() => sent(1001)[0]);
    expect(JSON.parse(reply.body.text).msgs).toEqual(["项目 A 进展"]);
    expect(calls.find((c) => c.method === "sendChatAction")?.body).toMatchObject({ chat_id: "1001", action: "typing" });
    expect(await one(app.db, "select space_id from conversations where channel='telegram' and external_id='1001'")).toEqual({ space_id: space.id });
    app.config.telegram.defaultSpace = "personal";
  }, 60_000);

  it("认人：绑了 telegram 的成员能对话；不认识的人和群里没点名的消息不开运行", async () => {
    const member = await createUser(app, { name: "小王" });
    await linkIdentity(app, member.id, "telegram", "2002");
    message(2002, "帮我看看项目 A");
    await until(() => sent(2002)[0]);
    expect((await one<{ user_id: string }>(app.db, "select user_id from conversations where channel='telegram' and external_id='2002'"))?.user_id).toBe(member.id);
    const runs = (await one<{ n: number }>(app.db, "select count(*) n from runs"))!.n;
    message(3003, "你好");
    message(1001, "群里随便聊聊", { id: -100, type: "supergroup" });
    await settle();
    expect(sent(3003)).toEqual([]);
    expect(sent(-100)).toEqual([]);
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs"))!.n).toBe(runs);
  }, 60_000);

  it("群里只认完整的机器人用户名，给别人的命令和正文里的邮箱不算点名", async () => {
    const group = (text: string, entities?: TgMessage["entities"]) =>
      inbound(app, inst, { message_id: 1, chat: { id: -10, type: "group" }, from: { id: 1001 }, text, entities }, "omem_test_bot");
    for (const text of ["@omem_test_bot2 查一下", "/help@another_bot", "通知 test@omem_test_bot.example"]) {
      expect((await group(text))?.addressed).toBeFalsy();
    }
    expect(await group("@omem_test_bot2 请查一下 @Omem_Test_Bot")).toMatchObject({ addressed: true, text: "@omem_test_bot2 请查一下" });
    expect(await group("@omem_test_bot", [{ type: "code", offset: 0, length: 14 }])).toMatchObject({ addressed: false, text: "@omem_test_bot" });
    expect(await group("📝 @omem_test_bot", [{ type: "mention", offset: 3, length: 14 }])).toMatchObject({ addressed: true, text: "📝" });
    expect(await group("/help@Omem_Test_Bot")).toMatchObject({ addressed: true, text: "/help" });
    expect(await group("/help")).toMatchObject({ addressed: true, text: "/help" });
  });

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
    const thread = (await one<{ id: string; key: string }>(app.db, "select id, external_id key from conversations where channel='telegram' and external_id like '-300%'"))!;
    expect(thread.key).toBe("-300#77");
    await deliverToThread(app, thread.id, "后续结果");
    expect(sent(-300).at(-1)!.body).toMatchObject({ text: "后续结果", message_thread_id: 77 });
    message(1001, "@omem_test_bot 不在话题里", { id: -400, type: "supergroup" }, { message_thread_id: 12 });
    const plain = await until(() => sent(-400)[0]);
    expect(plain.body.message_thread_id).toBeUndefined();
  }, 60_000);

  it("通知：发到本人私聊；replaces 改原消息不另发；静默的新通知不发", async () => {
    const first = await notify(app, { userId: "owner", title: "等你决定", body: "项目 A 的方案", urgency: "urgent" });
    await until(() => sent(1001).find((c) => c.body.text === "等你决定\n项目 A 的方案"));
    const kept = async (id: string) => JSON.parse((await one<{ context: string }>(app.db, "select context from notifications where id=?", id))!.context) as { telegramChat?: string; telegramMessage?: string };
    const messageId = await until(async () => (await kept(first.id)).telegramMessage);
    expect((await kept(first.id)).telegramChat).toBe("1001");
    await notify(app, { userId: "owner", title: "已决定", body: "用方案 A", urgency: "silent", replaces: first.id });
    const edit = await until(() => calls.find((c) => c.method === "editMessageText"));
    expect(edit.body).toMatchObject({ chat_id: "1001", message_id: Number(messageId), text: "已决定\n用方案 A" });
    const second = await notify(app, { userId: "owner", title: "又变了", body: "改用方案 B", urgency: "urgent", replaces: first.id });
    await until(() => calls.filter((c) => c.method === "editMessageText").length === 2);
    expect(calls.filter((c) => c.method === "editMessageText")[1].body).toMatchObject({ message_id: Number(messageId), text: "又变了\n改用方案 B" });
    expect(sent(1001)).toHaveLength(1);
    expect(await until(async () => (await kept(second.id)).telegramMessage)).toBe(messageId);
    await notify(app, { userId: "owner", title: "只在网页上", urgency: "silent" });
    await settle();
    expect(sent(1001)).toHaveLength(1);
  });

  describe("长通知分片", () => {
    const context = async (id: string) => JSON.parse((await one<{ context: string }>(app.db, "select context from notifications where id=?", id))!.context) as { telegramMessage?: string; telegramStale?: string | null };
    const kept = async (id: string) => (await context(id)).telegramMessage;
    const long = (tag: string) => Array.from({ length: 500 }, (_, i) => `${tag}第 ${i + 1} 行明细`).join("\n");
    const method = (m: string) => calls.filter((c) => c.method === m);

    it("两条分片的旧通知换成一条：改第一条，删掉第二条，新通知只记一条", async () => {
      const first = await notify(app, { userId: "owner", title: "长清单", body: long("旧"), urgency: "urgent" });
      const ids = (await until(async () => (await kept(first.id))?.includes(",") && await kept(first.id)))!.split(",");
      expect(ids).toHaveLength(2);
      expect(sent(1001)).toHaveLength(2);
      const second = await notify(app, { userId: "owner", title: "清单已处理", body: "全部完成", urgency: "urgent", replaces: first.id });
      await until(() => kept(second.id));
      expect(method("editMessageText").map((c) => [String(c.body.message_id), c.body.text])).toEqual([[ids[0], "清单已处理\n全部完成"]]);
      expect(method("deleteMessage").map((c) => String(c.body.message_id))).toEqual([ids[1]]);
      expect(sent(1001)).toHaveLength(2);
      expect(await kept(second.id)).toBe(ids[0]);
    });

    it("一条的旧通知换成两条分片：改第一条，补发第二条，两条拼起来是完整的新正文", async () => {
      const first = await notify(app, { userId: "owner", title: "短清单", body: "待处理", urgency: "urgent" });
      const id = await until(() => kept(first.id));
      const body = long("新");
      const second = await notify(app, { userId: "owner", title: "清单展开", body, urgency: "urgent", replaces: first.id });
      const ids = (await until(async () => (await kept(second.id))?.includes(",") && await kept(second.id)))!.split(",");
      expect(ids[0]).toBe(id);
      const [edit] = method("editMessageText");
      expect(String(edit.body.message_id)).toBe(id);
      const tail = sent(1001).at(-1)!;
      expect(sent(1001)).toHaveLength(2);
      expect(`${edit.body.text}\n${tail.body.text}`).toBe(`清单展开\n${body}`);
      expect(edit.body.text.length).toBeLessThanOrEqual(3900);
      expect(method("deleteMessage")).toEqual([]);
    });

    const webUrl = app.config.webUrl;
    afterEach(() => {
      pause?.release();
      pause = undefined;
      app.config.webUrl = webUrl;
      editError = undefined;
    });

    const hint = "到 omem 网页的「通知」查看全文";
    const update = async (replaces: string, body: string) => {
      const next = await notify(app, { userId: "owner", title: "新", body, urgency: "silent", replaces, link: "https://example.org/source" });
      await until(() => kept(next.id));
      return next;
    };

    it("静默更新刚好一条时显示全文，多一个字只改原消息，网页保留完整正文", async () => {
      app.config.webUrl = "https://omem.example.com/app/";
      const first = await notify(app, { userId: "owner", title: "待处理", urgency: "urgent" });
      const id = await until(() => kept(first.id));
      const text = "字".repeat(TG_MAX - "新\n".length);
      const exact = await update(first.id, text);
      expect(method("editMessageText")[0].body).toEqual({ chat_id: "1001", message_id: Number(id), text: `新\n${text}`, disable_web_page_preview: true });
      const prefix = "✅🚀<b>进展</b> **正文** &amp; ";
      const end = prefix.padEnd(TG_MAX - `新\n…\n\n${hint}`.length - 2, "字");
      const body = `${end}👩‍💻`.padEnd(text.length + 1, "文");
      const overflow = await update(exact.id, body);
      expect(method("sendMessage")).toHaveLength(1);
      expect(await kept(overflow.id)).toBe(id);
      const edit = method("editMessageText")[1].body;
      expect(edit.text).toBe(`新\n${end}…\n\n${hint}`);
      expect(edit.text.length).toBeLessThanOrEqual(TG_MAX);
      expect(edit.entities).toEqual([{ type: "text_link", offset: edit.text.indexOf(hint), length: hint.length, url: "https://omem.example.com/app/#/notifications" }]);
      expect(edit.parse_mode).toBeUndefined();
      expect(edit.reply_markup).toBeUndefined();
      const page = await server.inject({ method: "GET", url: "/api/notifications" });
      expect(page.statusCode).toBe(200);
      expect(page.json<{ notifications: { id: string; body: string }[] }>().notifications.find((n) => n.id === overflow.id)?.body).toBe(body);
    });

    it("原来两条消息，静默更新只在最后一条提示，缩短后再变长也不补发", async () => {
      app.config.webUrl = "https://omem.example.com";
      const first = await notify(app, { userId: "owner", title: "旧", body: long("旧"), urgency: "urgent" });
      const ids = (await until(() => kept(first.id))).split(",");
      expect(ids).toHaveLength(2);
      const full = "行".repeat(2600) + "\n" + "文".repeat(TG_MAX * 2 - 2603);
      const fit = await update(first.id, full);
      const edits = method("editMessageText");
      expect(edits.map((e) => e.body.text).join("")).toBe(`新\n${full}`);
      const more = await update(fit.id, "字".repeat(TG_MAX * 2));
      expect(await kept(more.id)).toBe(ids.join(","));
      const latest = method("editMessageText").slice(2);
      expect(latest[0].body.text).not.toContain(hint);
      expect(latest[1].body.text).toContain(hint);
      expect(latest[0].body.entities).toBeUndefined();
      expect(latest[1].body.entities[0].url).toBe("https://omem.example.com/#/notifications");
      const short = await update(more.id, "好了");
      expect(await kept(short.id)).toBe(ids[0]);
      expect(method("editMessageText").at(-1)!.body.entities).toBeUndefined();
      expect(method("deleteMessage").map((c) => String(c.body.message_id))).toEqual([ids[1]]);
      const longer = await update(short.id, long("再").repeat(2));
      expect(await kept(longer.id)).toBe(ids[0]);
      expect(method("editMessageText").map((e) => String(e.body.message_id))).toEqual([...ids, ...ids, ids[0], ids[0]]);
      expect(method("sendMessage")).toHaveLength(2);
    });

    it("没有可用网页地址时只提示去通知页，不拼来源链接，不留下半个转义字符", async () => {
      let current = await notify(app, { userId: "owner", title: "待处理", urgency: "urgent" });
      await until(() => kept(current.id));
      const prefix = "文".repeat(TG_MAX - `新\n…\n\n${hint}`.length - 2);
      for (const url of [undefined, "http://localhost:4317", "javascript:void(0)", "https://u:p@example.org", "https://example.org/?token=fake", "https://example.org/#/share"]) {
        app.config.webUrl = url;
        current = await update(current.id, prefix + "&amp;" + "字".repeat(100));
        const edit = method("editMessageText").at(-1)!.body;
        expect(edit.text).toBe(`新\n${prefix}…\n\n${hint}`);
        expect(edit.entities).toBeUndefined();
        expect(edit.reply_markup).toBeUndefined();
      }
      expect(method("sendMessage")).toHaveLength(1);
    });

    it("原文未变和第二条编辑失败都不补发，下一次静默更新仍能找到两条原消息", async () => {
      const body = long("原");
      const first = await notify(app, { userId: "owner", title: "新", body, urgency: "urgent" });
      const ids = (await until(() => kept(first.id))).split(",");
      editError = { id: ids[0], description: "Bad Request: message is not modified" };
      const same = await update(first.id, body);
      expect(method("editMessageText").map((c) => c.body.text)).toEqual(sent(1001).map((c) => c.body.text));
      editError = { id: ids[1], description: "Bad Request: message can't be edited" };
      const failed = await update(same.id, long("改"));
      expect(await kept(failed.id)).toBe(ids.join(","));
      editError = undefined;
      const retry = await update(failed.id, long("重试"));
      expect(await kept(retry.id)).toBe(ids.join(","));
      expect(method("editMessageText").map((c) => String(c.body.message_id))).toEqual([...ids, ...ids, ...ids]);
      expect(method("sendMessage")).toHaveLength(2);
      expect(method("deleteMessage")).toHaveLength(0);
    });

    it("收件人换绑或原通知没有消息 ID 时不动旧私聊，也不往新私聊补发", async () => {
      if (!inst.notice) throw new Error("Telegram 没有通知入口");
      const member = await createUser(app, { name: "小林" });
      await linkIdentity(app, member.id, "telegram", "5002");
      const old = await notify(app, { userId: member.id, title: "之前的状态" }, { push: false });
      await keepNoticeRefs(app, old.id, "5001", ["51"], [{ channel: "telegram", chatId: "5001", messageId: "50" }]);
      await expect(notify(app, { userId: "owner", title: "误用别人的通知", urgency: "silent", replaces: old.id })).rejects.toMatchObject({ status: 404 });
      const changed = await notify(app, { userId: member.id, title: "已换绑", body: long("换绑"), urgency: "silent", replaces: old.id }, { push: false });
      await inst.notice(changed, "silent");
      expect(await kept(changed.id)).toBeUndefined();
      const next = await notify(app, { userId: member.id, title: "无旧消息", body: long("无"), replaces: changed.id }, { push: false });
      await inst.notice(next, "silent");
      expect(calls).toEqual([]);
    });

    it("首条消息还没拿到编号，连续两次静默更新都等原编号写回，无关通知照发", async () => {
      const gate = delayOne("sendMessage");
      try {
        const first = await notify(app, { userId: "owner", title: "甲", urgency: "urgent" });
        await until(() => gate.started);
        const next = await notify(app, { userId: "owner", title: "乙", urgency: "silent", replaces: first.id });
        const last = await notify(app, { userId: "owner", title: "丙", urgency: "silent", replaces: next.id });
        const other = await notify(app, { userId: "owner", title: "独立通知", urgency: "urgent" });
        await until(() => kept(other.id));
        gate.release();
        const id = await until(() => kept(first.id));
        expect(await until(() => kept(last.id))).toBe(id);
        expect(await kept(next.id)).toBe(id);
        expect(applied).toEqual(["乙\n", "丙\n"]);
        expect(method("sendMessage")).toHaveLength(2);
      } finally { gate.release(); }
    });

    it.each([false, true])("编辑回调延迟时按通知顺序改原消息，先缩短再增长（共同替换第一条 %s）", async (same) => {
      const first = await notify(app, { userId: "owner", title: "甲", body: long("旧"), urgency: "urgent" });
      const [id, extra] = (await until(() => kept(first.id))).split(",");
      const gate = delayOne("editMessageText");
      try {
        const next = await notify(app, { userId: "owner", title: "乙", body: "变短", urgency: "silent", replaces: first.id });
        await until(() => gate.started);
        const last = await notify(app, { userId: "owner", title: "丙", body: long("新"), urgency: "silent", replaces: same ? first.id : next.id });
        expect(method("editMessageText")).toHaveLength(1);
        gate.release();
        expect(await until(() => kept(last.id))).toBe(id);
        expect(applied.map((text) => text[0])).toEqual(["乙", "丙"]);
        expect(applied[1]).toContain(hint);
        expect(method("deleteMessage").map((c) => String(c.body.message_id))).toEqual([extra]);
        expect(method("sendMessage")).toHaveLength(2);
      } finally { gate.release(); }
    });

    it.each([
      ["sendMessage", "首次分条发送"],
      ["editMessageText", "静默改下一条"],
      ["deleteMessage", "收起多余消息"],
    ])("请求 %s 还没返回时收件人换绑，停止%s", async (methodName) => {
      if (!inst.notice) throw new Error("Telegram 没有通知入口");
      const { id: userId } = await createUser(app, { name: "小禾" });
      await linkIdentity(app, userId, "telegram", "6101");
      const old = await notify(app, { userId, title: "之前", body: "字".repeat(TG_MAX * 2), urgency: "urgent" });
      await until(() => kept(old.id));
      calls.length = 0;
      const replaces = methodName === "sendMessage" ? undefined : old.id;
      const body = methodName === "deleteMessage" ? "缩短" : long("改");
      const next = await notify(app, { userId, title: "之后", body, urgency: replaces ? "silent" : "urgent", replaces }, { push: false });
      const gate = delayOne(methodName);
      const pending = inst.notice(next, next.urgency!);
      let sentBefore;
      try {
        await until(() => gate.started);
        sentBefore = calls.length;
        await unlinkIdentity(app, "telegram", "6101");
        await linkIdentity(app, userId, "telegram", "6102");
      } finally { gate.release(); }
      await pending;
      expect(calls).toHaveLength(sentBefore);
      expect(await kept(next.id)).toBeUndefined();
    });

    it("编辑途中替换整个 Telegram 配置时也要核对本人私聊", async () => {
      if (!inst.notice) throw new Error("Telegram 没有通知入口");
      const first = await notify(app, { userId: "owner", title: "之前", body: long("旧"), urgency: "urgent" });
      await until(() => kept(first.id));
      const next = await notify(app, { userId: "owner", title: "之后", body: long("新"), urgency: "silent", replaces: first.id }, { push: false });
      const original = app.config.telegram;
      const gate = delayOne("editMessageText");
      try {
        const pending = inst.notice(next, "silent");
        await until(() => gate.started);
        app.config.telegram = { ...original, ownerChatId: "1002" };
        gate.release();
        await pending;
        expect(method("editMessageText")).toHaveLength(1);
        expect(await kept(next.id)).toBeUndefined();
      } finally { app.config.telegram = original; }
    });

    it("再次替换同一条旧通知，已删除的尾条不再占位置，剩下的一条给出全文提示", async () => {
      const first = await notify(app, { userId: "owner", title: "甲", body: long("旧"), urgency: "urgent" });
      const [id, extra] = (await until(() => kept(first.id))).split(",");
      await update(first.id, "先缩短");
      editError = { id: extra, description: "Bad Request: message to edit not found" };
      const last = await update(first.id, long("再"));
      expect(await kept(last.id)).toBe(id);
      expect(applied.at(-1)).toContain(hint);
      expect(method("sendMessage")).toHaveLength(2);
    });

    it("普通分片保留组合表情，末条编辑前若网页正文已被替换就不再加全文链接", async () => {
      app.config.webUrl = "https://omem.example.com";
      const first = await notify(app, { userId: "owner", title: "甲", body: long("旧"), urgency: "urgent" });
      await until(() => kept(first.id));
      const joined = await update(first.id, "字".repeat(TG_MAX - "新\n👩".length) + "👩‍💻备注");
      expect(applied[1]).toBe("👩‍💻备注");
      const gate = delayOne("editMessageText");
      try {
        const next = await notify(app, { userId: "owner", title: "乙", body: long("乙").repeat(2), urgency: "silent", replaces: joined.id });
        await until(() => gate.started);
        await notify(app, { userId: "owner", title: "丙", replaces: next.id }, { push: false });
        gate.release();
        await until(() => kept(next.id));
        expect(applied.at(-1)).toContain("只显示了前一部分");
        expect(method("editMessageText").at(-1)!.body.entities).toBeUndefined();
      } finally { gate.release(); }
    });

    it("网页汇总只列条目时，不提示查看全文", async () => {
      app.config.webUrl = "https://omem.example.com";
      const first = await notify(app, { userId: "owner", title: "之前的状态", urgency: "urgent" });
      await until(() => kept(first.id));
      const next = await notify(app, { userId: "owner", title: "汇总", body: long("明细"), urgency: "silent", replaces: first.id, bundle: [first.id] });
      await until(() => kept(next.id));
      const edit = method("editMessageText")[0].body;
      expect(edit.text).toContain("只显示了前一部分");
      expect(edit.entities).toBeUndefined();
      expect(method("sendMessage")).toHaveLength(1);
    });

    it("多余的旧分片删不掉（太久了）时改成“已过时”", async () => {
      failDelete = true;
      try {
        const first = await notify(app, { userId: "owner", title: "长清单二", body: long("旧"), urgency: "urgent" });
        const ids = (await until(async () => (await kept(first.id))?.includes(",") && await kept(first.id)))!.split(",");
        const second = await notify(app, { userId: "owner", title: "清单二已处理", body: "完成", urgency: "urgent", replaces: first.id });
        await until(() => kept(second.id));
        await until(() => method("editMessageText").length === 2);
        expect(method("editMessageText").map((c) => [String(c.body.message_id), c.body.text])).toEqual([[ids[0], "清单二已处理\n完成"], [ids[1], STALE]]);
        expect((await context(second.id)).telegramStale).toBeNull();
      } finally { failDelete = false; }
    });

    it("多余的旧分片删不掉也标不上时记下来，下一次新状态再清", async () => {
      failDelete = failMark = true;
      let ids: string[];
      let second: { id: string };
      try {
        const first = await notify(app, { userId: "owner", title: "长清单三", body: long("旧"), urgency: "urgent" });
        ids = (await until(async () => (await kept(first.id))?.includes(",") && await kept(first.id)))!.split(",");
        second = await notify(app, { userId: "owner", title: "清单三已处理", body: "完成", urgency: "urgent", replaces: first.id });
        await until(() => kept(second.id));
        expect(await kept(second.id)).toBe(ids[0]);
        expect((await context(second.id)).telegramStale).toBe(ids[1]);
      } finally { failDelete = failMark = false; }
      calls.length = 0;
      const third = await notify(app, { userId: "owner", title: "清单三已归档", body: "完成", urgency: "urgent", replaces: second.id });
      await until(() => kept(third.id));
      expect(method("editMessageText").map((c) => [String(c.body.message_id), c.body.text])).toEqual([[ids[0], "清单三已归档\n完成"]]);
      expect(method("deleteMessage").map((c) => String(c.body.message_id))).toEqual([ids[1]]);
      expect(await context(third.id)).toMatchObject({ telegramMessage: ids[0], telegramStale: null });
    });
  });

  describe("提问卡", () => {
    const conversation = async () => (await one<{ id: string }>(app.db, "select id from conversations where channel='telegram' and external_id='1001'"))?.id
      ?? (await createThread(app, { spaceId: "personal", channel: "telegram", key: "1001", userId: "owner", settings: {} })).id;
    const press = (from: number, data: string) => push({ callback_query: { id: `cb-${nextUpdate}`, from: { id: from }, data } });
    const acks = () => calls.filter((c) => c.method === "answerCallbackQuery");
    const edits = () => calls.filter((c) => c.method === "editMessageText");
    // Closing a card comes before its answer reaches the conversation and starts the next turn.
    const waitForReply = async (askId: string) => {
      const ask = await getAsk(app, askId);
      const answer = describeAnswer(ask);
      const runId = await until(async () => (await conversationMessages(app, ask.conversationId!))
        .findLast((m) => m.role === "user" && m.text.endsWith(answer))?.runId ?? undefined);
      expect((await waitForRun(app, runId)).status).toBe("done");
    };
    /** The card's sendMessage, once the message it became is kept on the ask (so later edits find it). */
    const card = async (askId: string) => {
      const msg = await until(() => sent(1001).find((c) => JSON.stringify(c.body.reply_markup ?? {}).includes(askId)));
      await until(async () => JSON.parse((await one<{ context: string | null }>(app.db, "select context from asks where id=?", askId))?.context ?? "{}").telegramMessage);
      return msg;
    };

    it("会话在 Telegram 上的提问画成按钮卡；点按钮经 answerAsk 回答，卡改成“已回答”并去掉按钮，回调都应答", async () => {
      const ask = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", question: "选哪个方案？", options: [{ label: "方案 A" }, { label: "方案 B" }] });
      const msg = await card(ask.id);
      expect(msg.body.reply_markup.inline_keyboard).toEqual([[{ text: "1. 方案 A", callback_data: `a:${ask.id}:0` }], [{ text: "2. 方案 B", callback_data: `a:${ask.id}:1` }]]);
      expect(msg.body.text).toContain("选哪个方案？");
      press(1001, `a:${ask.id}:1`);
      await until(async () => (await getAsk(app, ask.id)).status === "answered");
      expect(await getAsk(app, ask.id)).toMatchObject({ choice: 1, answer: "方案 B", answeredBy: "owner" });
      const edit = await until(() => edits()[0]);
      expect(edit.body).toMatchObject({ chat_id: "1001", text: "需要你回答：选哪个方案？\n\n已回答：方案 B", reply_markup: { inline_keyboard: [] } });
      await until(() => acks().length === 1);
      expect(acks().map((c) => c.body)).toEqual([{ callback_query_id: expect.any(String), text: "已回答" }]);
      // Pressed again on the old card: acknowledged, nothing answered twice.
      press(1001, `a:${ask.id}:0`);
      await until(() => acks().length === 2);
      expect(acks()[1].body.text).toBe("已经处理过了");
      expect((await getAsk(app, ask.id)).choice).toBe(1);
      await waitForReply(ask.id);
    }, 60_000);

    it("回编号作答的旧办法仍然有效，回答后卡同样改掉", async () => {
      const ask = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", question: "什么时候上线？", options: [{ label: "本周" }, { label: "下周" }] });
      await card(ask.id);
      message(1001, "2");
      await until(async () => (await getAsk(app, ask.id)).status === "answered");
      expect(await getAsk(app, ask.id)).toMatchObject({ choice: 1, answer: "下周" });
      expect((await until(() => edits().find((c) => String(c.body.text).includes("什么时候上线")))).body.text).toContain("已回答：下周");
      await waitForReply(ask.id);
    }, 60_000);

    it("失效后卡改成“已失效”；改了问题的提问改卡并保留按钮", async () => {
      const ask = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", question: "要不要发周报？", options: [{ label: "发" }] });
      await card(ask.id);
      await reviseAsk(app, ask.id, "要不要今天发周报？", { label: "不发" });
      const revised = await until(() => edits()[0]);
      expect(revised.body.text).toContain("要不要今天发周报？");
      expect(revised.body.reply_markup.inline_keyboard).toHaveLength(2);
      await cancelAsk(app, ask.id, "本人在网页上处理了");
      const closed = await until(() => edits()[1]);
      expect(closed.body).toMatchObject({ text: "需要你回答：要不要今天发周报？\n\n已失效\n本人在网页上处理了", reply_markup: { inline_keyboard: [] } });
    });

    it("审批卡两个按钮；不认识的人、不是问他的、坏掉的按钮都应答并说明，提问不动", async () => {
      const ask = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", kind: "approval", question: "允许删除临时分支？", tool: "example_tool", args: {} });
      const msg = await card(ask.id);
      expect(msg.body.reply_markup.inline_keyboard).toEqual([[{ text: "批准", callback_data: `a:${ask.id}:y` }, { text: "拒绝", callback_data: `a:${ask.id}:n` }]]);
      const member = await createUser(app, { name: "小林" });
      await linkIdentity(app, member.id, "telegram", "5005");
      press(6006, `a:${ask.id}:y`);
      press(5005, `a:${ask.id}:y`);
      press(1001, "unknown");
      await until(() => acks().length === 3);
      expect(acks().map((c) => c.body.text)).toEqual(["你不能回答这个提问", "没有这个提问", "这个按钮已经失效了"]);
      expect((await getAsk(app, ask.id)).status).toBe("pending");
      press(1001, `a:${ask.id}:n`);
      await until(async () => (await getAsk(app, ask.id)).status === "answered");
      expect((await getAsk(app, ask.id)).approved).toBe(false);
      expect((await until(() => edits()[0])).body.text).toBe("需要你批准：允许删除临时分支？\n\n已拒绝");
      expect(acks()).toHaveLength(4);
      await waitForReply(ask.id);
    });

    it("带 handler 的宿主提问、带表单的提问不画按钮卡，退成文本（表单带网页链接）", async () => {
      const host = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", question: "按评审计划改？", options: [{ label: "改" }, { label: "不改" }], context: { handler: "example-plan" } });
      const text = await until(() => sent(1001).find((c) => String(c.body.text).includes("按评审计划改？")));
      expect(text.body.reply_markup).toBeUndefined();
      expect(text.body.text).toContain("1. 改");
      const form = await createAsk(app, { runId: null, conversationId: await conversation(), userId: "owner", question: "填一下上线信息", ui: { fields: [{ id: "date", label: "上线日期", type: "date", required: true }] } });
      const formText = await until(() => sent(1001).find((c) => String(c.body.text).includes("填一下上线信息")));
      expect(formText.body.reply_markup).toBeUndefined();
      expect(formText.body.text).toContain(`#/ui/${form.id}`);
      expect((await getAsk(app, host.id)).status).toBe("pending");
    });
  });
});

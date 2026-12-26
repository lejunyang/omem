// The optional parts S2 added to the contract: a reply under a message, a dedupe key and posting as the caller.
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { App } from "../../../../src/core/app.ts";
import type { ChannelInstance } from "../../../../src/kernel/channels/contract.ts";
import { channelOf, deliverTo, registerChannel, sendTo } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setTelegramFetch } from "../../../../src/adapters/channels/telegram/api.ts";
import { startTelegram } from "../../../../src/adapters/channels/telegram/telegram.ts";
import { startOneBot } from "../../../../src/adapters/channels/onebot/onebot.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";
import { fakeLark } from "./lark-fake.ts";

const apps: App[] = [], undo: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const u of undo.splice(0).reverse()) await u();
  for (const app of apps.splice(0)) app.db.close();
  syncModules({ modules: { disabled: [] } });
});
async function open(config: Record<string, unknown> = {}) {
  const app = await testApp(await testHome(config));
  apps.push(app);
  return app;
}
const replyUnder = { channel: "lark", chatId: "oc_demo", kind: "group" as const, replyTo: "om_trigger", underMessage: {} };

it("一段长文本分几条发：去重键第一条原样，后面每条各带序号；没有去重键时每条的 meta 不变", async () => {
  const app = await open();
  const send = vi.fn<ChannelInstance["send"]>(async to => ({ channel: to.channel, chatId: to.chatId, messageId: "m1" }));
  undo.push(registerChannel(app, { id: "demo", provider: "demo", label: "演示", maxLength: 10, caps: {}, notice: false, direct: () => null, send }));
  const to = { channel: "demo", chatId: "c1", kind: "group" as const };
  await deliverTo(app, to, "第一段第一段第一段\n第二段第二段第二段\n第三段", { dedupeKey: "k", runId: "r1" });
  expect(send.mock.calls.map(c => [c[1], c[2]])).toEqual([
    ["第一段第一段第一段", { dedupeKey: "k", runId: "r1" }], ["第二段第二段第二段", { dedupeKey: "k:2", runId: "r1" }], ["第三段", { dedupeKey: "k:3", runId: "r1" }],
  ]);
  send.mockClear();
  await sendTo(app, to, "第一段第一段第一段\n第二段", { plain: true });
  expect(send.mock.calls.map(c => c[2])).toEqual([{ plain: true }, { plain: true }]);
});

it("飞书：回在消息下不带群 id、默认进话题；去重键是 uuid；没有 replyTo 时照普通地址发", async () => {
  const app = await open();
  const lark = fakeLark();
  undo.push(() => lark.stop());
  const main = larkChannelInstance(app, "main");
  await main.send(replyUnder, "默认进话题", { dedupeKey: "key-1" });
  await main.send({ ...replyUnder, topicId: "omt_ignored", underMessage: { inThread: false } }, "不进话题", {});
  await main.send({ channel: "lark", chatId: "oc_demo", kind: "group", underMessage: { inThread: true } }, "没有 replyTo", { dedupeKey: "key-2", plain: true });
  const { requests } = lark.take();
  expect(requests.map(r => r.args)).toEqual([
    { path: { message_id: "om_trigger" }, data: expect.objectContaining({ msg_type: "interactive", reply_in_thread: true, uuid: "key-1" }) },
    { path: { message_id: "om_trigger" }, data: expect.not.objectContaining({ uuid: expect.anything() }) },
    { params: { receive_id_type: "chat_id" }, data: { receive_id: "oc_demo", msg_type: "text", content: JSON.stringify({ text: "没有 replyTo" }), uuid: "key-2" } },
  ]);
  expect((requests[1].args as { data: { reply_in_thread: boolean } }).data.reply_in_thread).toBe(false);
});

it("飞书：asCaller 在主实例上以调用方所在的机器人发、回执记那个机器人；在别的实例上仍用它自己的机器人，但 @ 按调用方查", async () => {
  const app = await open();
  testLarkConfig(app).bots.push({ id: "helper", appId: "cli_helper", enabled: true } as never);
  const lark = fakeLark({ bots: ["main", "helper"] });
  undo.push(() => lark.stop());
  const main = larkChannelInstance(app, "main"), helper = larkChannelInstance(app, "helper");
  const asHelper = await withBot("helper", () => main.send(replyUnder, "@小王 看下", { asCaller: true }));
  expect(asHelper).toMatchObject({ channel: "lark:helper" });
  const fromMain = await withBot("main", () => helper.send({ ...replyUnder, channel: "lark:helper" }, "@小王 看下", { asCaller: true }));
  expect(fromMain).toMatchObject({ channel: "lark:helper" });
  // Without it an instance switches to its own bot first, as it always did.
  await withBot("main", () => helper.send({ ...replyUnder, channel: "lark:helper" }, "@小王 看下", {}));
  const seen = lark.take();
  expect(seen.requests.map(r => r.bot)).toEqual(["helper", "helper", "helper"]);
  expect(seen.lookups.map(l => l.bot)).toEqual(["helper", "main", "helper"]);
  expect(seen.receipts.map(r => (r as { bot: string }).bot)).toEqual(["helper", "helper", "helper"]);
});

it("Telegram 收到回在消息下、去重键和 asCaller 时不报错，照常发文本", async () => {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  setTelegramFetch((async (url: string | URL, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (method === "getUpdates") { await new Promise(r => setTimeout(r, 15)); return new Response(JSON.stringify({ ok: true, result: [] })); }
    calls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 7, chat: { id: 1001 } } : { id: 9, username: "demo_bot" } }));
  }) as typeof fetch);
  process.env.OMEM_TELEGRAM_TOKEN = "123:TEST";
  const app = await open({ telegram: { ownerChatId: "1001" } });
  await startTelegram(app);
  undo.push(() => setTelegramFetch(null), () => channelOf(app, "telegram")?.stop?.());
  const ref = await deliverTo(app, { channel: "telegram", chatId: "1001", kind: "p2p", replyTo: "5", underMessage: { inThread: true } }, "你好", { dedupeKey: "k", asCaller: true, plain: true });
  expect(ref).toMatchObject({ channel: "telegram", chatId: "1001", messageId: "7" });
  expect(calls.filter(c => c.method === "sendMessage")).toEqual([{ method: "sendMessage", body: expect.objectContaining({ chat_id: "1001", text: "你好" }) }]);
});

it("OneBot 收到回在消息下、去重键和 asCaller 时不报错，照常发文本", async () => {
  const wss = new WebSocketServer({ port: 0 });
  const sent: { action: string; params: Record<string, unknown> }[] = [];
  const connected = new Promise<void>(resolve => wss.once("connection", s => { s.on("message", d => sent.push(JSON.parse(String(d)))); resolve(); }));
  const app = await open({ onebot: { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, ownerUserId: "42" } });
  await startOneBot(app);
  undo.push(() => new Promise<void>(resolve => { for (const c of wss.clients) c.terminate(); wss.close(() => resolve()); }), () => channelOf(app, "onebot")?.stop?.());
  await connected;
  // The server sees the connection a moment before the adapter's socket counts as open; OneBot drops sends until then.
  await vi.waitFor(async () => {
    await deliverTo(app, { channel: "onebot", chatId: "group:7", kind: "group", replyTo: "5", underMessage: {} }, "你好", { dedupeKey: "k", asCaller: true });
    expect(sent.filter(m => m.action === "send_group_msg").at(-1)).toMatchObject({ action: "send_group_msg", params: { group_id: 7, message: "你好" } });
  });
});

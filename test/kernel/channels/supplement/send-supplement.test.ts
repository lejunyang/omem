import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { App } from "../../../../src/core/app.ts";
import type { ChannelInstance } from "../../../../src/kernel/channels/contract.ts";
import { channelOf, deliverTo, registerChannel, sendTo } from "../../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setTelegramFetch } from "../../../../src/adapters/channels/telegram/api.ts";
import { startTelegram } from "../../../../src/adapters/channels/telegram/telegram.ts";
import { startOneBot } from "../../../../src/adapters/channels/onebot/onebot.ts";
import { testApp, testHome } from "../../../helpers.ts";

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
function fake(app: App, id = "demo") {
  const send = vi.fn<ChannelInstance["send"]>(async to => ({ channel: to.channel, chatId: to.chatId, messageId: "m1" }));
  undo.push(registerChannel(app, { id, provider: id, label: "演示", maxLength: 18000, caps: {}, notice: false, direct: () => null, send }));
  return send;
}
const cited = "结论见 [记录](src:s_demo#L1-L2)";

it("plain 的发送不改写引用，原样交给实例并带上 plain", async () => {
  const app = await open();
  const send = fake(app);
  await sendTo(app, { channel: "demo", chatId: "c1", kind: "group" }, cited, { plain: true, runId: "r1" });
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel: "demo", chatId: "c1", kind: "group" }, cited, { plain: true, runId: "r1" });
});

it("必须送到的发送：正文原样、同一条消息；没有实例时抛错", async () => {
  const app = await open();
  const send = fake(app);
  expect(await deliverTo(app, { channel: "demo", chatId: "c1", kind: "group" }, cited, { runId: "r1" })).toEqual({ channel: "demo", chatId: "c1", messageId: "m1" });
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel: "demo", chatId: "c1", kind: "group" }, cited, { runId: "r1" });
  await expect(deliverTo(app, { channel: "missing", chatId: "c1", kind: "group" }, "你好")).rejects.toThrow("渠道 missing 未连接");
  expect(await sendTo(app, { channel: "missing", chatId: "c1", kind: "group" }, "你好")).toBeNull();
});

it("飞书没有实例时，必须送到的发送抛 sendLark 在机器人没连上时的那句话", async () => {
  const app = await open();
  const main = deliverTo(app, { channel: "lark", chatId: "oc_demo", kind: "group" }, "你好", { plain: true });
  await expect(main).rejects.toMatchObject({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
  await expect(deliverTo(app, { channel: "lark:helper", chatId: "oc_demo", kind: "group" }, "你好")).rejects.toMatchObject({ message: "飞书机器人 helper 未连接", status: 503 });
});

it("飞书模块关着时，必须送到的发送仍报飞书没连上的那句和 503；没有登记说法的渠道报通用的未连接", async () => {
  const app = await open({ modules: { disabled: ["lark"] } });
  await expect(deliverTo(app, { channel: "lark", chatId: "oc_demo", kind: "group" }, "你好"))
    .rejects.toMatchObject({ message: "飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务", status: 503 });
  await expect(deliverTo(app, { channel: "demo", chatId: "c1", kind: "group" }, "你好")).rejects.toThrow("渠道 demo 未连接");
});

it("Telegram 收到带 plain 的发送照常发文本", async () => {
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
  const ref = await deliverTo(app, { channel: "telegram", chatId: "1001", kind: "p2p" }, cited, { plain: true });
  expect(ref).toMatchObject({ channel: "telegram", chatId: "1001", messageId: "7" });
  expect(calls.filter(c => c.method === "sendMessage")).toEqual([{ method: "sendMessage", body: expect.objectContaining({ chat_id: "1001", text: cited }) }]);
});

it("OneBot 收到带 plain 的发送照常发文本", async () => {
  const wss = new WebSocketServer({ port: 0 });
  const sent: { action: string; params: Record<string, unknown> }[] = [];
  const connected = new Promise<void>(resolve => wss.once("connection", s => { s.on("message", d => sent.push(JSON.parse(String(d)))); resolve(); }));
  const app = await open({ onebot: { url: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`, ownerUserId: "42" } });
  await startOneBot(app);
  undo.push(() => new Promise<void>(resolve => { for (const c of wss.clients) c.terminate(); wss.close(() => resolve()); }), () => channelOf(app, "onebot")?.stop?.());
  await connected;
  // The server sees the connection a moment before the adapter's socket counts as open; OneBot drops sends until then.
  await vi.waitFor(async () => {
    await deliverTo(app, { channel: "onebot", chatId: "group:7", kind: "group" }, cited, { plain: true });
    expect(sent.filter(m => m.action === "send_group_msg").at(-1)).toMatchObject({ action: "send_group_msg", params: { group_id: 7, message: cited } });
  });
});

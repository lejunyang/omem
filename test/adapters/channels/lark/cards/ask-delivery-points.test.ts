import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { askCard, registerLarkAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { askRenderers } from "../../../../../src/adapters/channels/lark/cards/renderers/index.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { addAskSink, askText, createAsk, getAsk, releaseAsk } from "../../../../../src/kernel/asks/asks.ts";
import type { ChannelInstance, ChatAddress } from "../../../../../src/kernel/channels/contract.ts";
import { registerChannel } from "../../../../../src/kernel/channels/registry.ts";
import { registerThreadSender } from "../../../../../src/kernel/agent/session/inbox.ts";
import { registerPluginChannel } from "../../../../../src/kernel/modules/plugins/catalog/channels.ts";
import type { LoadedPlugin } from "../../../../../src/kernel/modules/plugins/registry.ts";
import { all } from "../../../../../src/core/db.ts";
import { testApp } from "../../../../helpers.ts";

describe("提问投递和飞书渲染表", () => {
  const app = testApp();
  const post = vi.fn(async (_request: { data: { content: string } }) => ({ code: 0, data: { message_id: "om_card" } }));
  let unregister: () => void;
  beforeAll(() => {
    app.config.notify.quietStart = app.config.notify.quietEnd = 0;
    const inst = larkChannelInstance(app, "main");
    expect(inst.asks).toBeUndefined();
    expect(inst.caps.asks).toBeUndefined();
    unregister = registerChannel(app, inst);
    registerLarkAsks(app, () => "ou_owner");
    setLarkClient({ im: { message: { create: post, patch: async () => ({ code: 0 }) } } });
  });
  afterEach(() => { askRenderers.clear(); post.mockClear(); });
  afterAll(() => { unregister(); setLarkClient(null); app.db.close(); });

  it("deliverTo 指向指定群，覆盖原会话；没有地址仍发原群", async () => {
    const thread = createThread(app, { userId: "owner", channel: "lark", key: "oc_original", spaceId: "personal" });
    addMessage(app, thread.id, "user", "选哪个方案？");
    const deliverTo: ChatAddress = { channel: "lark", chatId: "oc_target", kind: "group" };
    createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "项目 A 选哪个方案？", context: { deliverTo } });
    await expect.poll(() => post.mock.calls.length).toBe(1);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ params: { receive_id_type: "chat_id" }, data: expect.objectContaining({ receive_id: "oc_target", msg_type: "interactive" }) }));
    createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "继续选哪个方案？" });
    await expect.poll(() => post.mock.calls.length).toBe(2);
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ receive_id: "oc_original" }) }));
  });

  it("handler 命中优先于 purpose，收到完整提问和渲染选项", () => {
    const ask = createAsk(app, { userId: "owner", runId: null, question: "项目 A", context: { held: true, handler: "example-handler", purpose: "example-purpose" } });
    const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "专用卡" }] } };
    const render = vi.fn(() => card);
    const purpose = vi.fn(() => ({}));
    askRenderers.set("example-handler", render);
    askRenderers.set("example-purpose", purpose);
    const opts = { mention: "ou_owner", note: "项目 A 的说明", title: "确认" };
    expect(askCard(app, ask, opts)).toBe(card);
    expect(render).toHaveBeenCalledExactlyOnceWith(app, ask, opts);
    expect(purpose).not.toHaveBeenCalled();
    expect(askCard(app, { ...ask, status: "answered" }, opts)).toBe(card);
  });

  it("purpose 命中使用专用卡，未命中使用原通用卡", () => {
    const ask = createAsk(app, { userId: "owner", runId: null, question: "项目 A 选哪一个？", options: [{ label: "方案 A" }], context: { held: true, handler: "example-unmatched", purpose: "example-purpose" } });
    const generic = askCard(app, ask);
    expect(JSON.stringify(generic)).toContain("项目 A 选哪一个");
    expect(JSON.stringify(generic)).toContain("opt_0");
    const card = { schema: "2.0", body: { elements: [] } };
    askRenderers.set("example-purpose", () => card);
    expect(askCard(app, getAsk(app, ask.id))).toBe(card);
    askRenderers.clear();
    expect(askCard(app, ask)).toEqual(generic);
  });

  it("真实发卡入口使用命中的渲染器", async () => {
    const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "项目 A 专用卡" }] } };
    askRenderers.set("example-delivery", () => structuredClone(card));
    createAsk(app, { userId: "owner", runId: null, question: "项目 A", context: { purpose: "example-delivery", deliverTo: { channel: "lark", chatId: "oc_target", kind: "group" } } });
    await expect.poll(() => post.mock.calls.length).toBe(1);
    expect(JSON.parse(post.mock.calls[0][0].data.content)).toEqual(card);
  });
});

describe("按渠道实例退化提问", () => {
  let app: ReturnType<typeof testApp>;
  const undo: (() => void)[] = [];
  beforeEach(() => { app = testApp(); });
  afterEach(() => { for (const u of undo.splice(0)) u(); app.db.close(); });
  const instance = (id: string): ChannelInstance => ({
    id, provider: "example", label: "示例渠道", maxLength: 4000, caps: {}, notice: false,
    direct: () => null, send: vi.fn(async () => null),
  });
  const askIn = (channel: string) => {
    const thread = createThread(app, { userId: "owner", channel, key: "example-room", spaceId: "personal" });
    return createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "项目 A 选哪一个？", options: [{ label: "方案 A" }], context: { held: true } });
  };

  it("登记实例没有 asks 时，按真实会话投递入口发编号文本", async () => {
    const inst = instance("example-text");
    undo.push(registerChannel(app, inst));
    const ask = askIn(inst.id);
    await releaseAsk(app, ask.id);
    expect(inst.send).toHaveBeenCalledExactlyOnceWith({ channel: inst.id, chatId: "example-room", kind: "p2p" }, askText(ask, app), { runId: null, conversationId: ask.conversationId });
    const messages = all<{ text: string; meta: string }>(app.db, "select text, meta from messages where conversation_id = ?", ask.conversationId);
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe(askText(ask, app));
    expect(JSON.parse(messages[0].meta)).toMatchObject({ ask: ask.id });
  });

  it("实例 asks 接住时发卡，拒绝展示时退成文本", async () => {
    const inst = instance("example-cards");
    const show = vi.fn(async () => true);
    inst.caps.asks = { forms: false, edit: false };
    inst.asks = { show };
    undo.push(registerChannel(app, inst));
    const ask = askIn(inst.id);
    await releaseAsk(app, ask.id);
    expect(show).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ask.id }));
    expect(inst.send).not.toHaveBeenCalled();
    show.mockResolvedValue(false);
    const second = askIn(inst.id);
    await releaseAsk(app, second.id);
    expect(inst.send).toHaveBeenCalledOnce();
  });

  it("旧提问出口接住时，即使实例没有 asks 也不退成文本", async () => {
    const inst = instance("example-legacy");
    undo.push(registerChannel(app, inst));
    const show = vi.fn(async () => true);
    undo.push(addAskSink({ show }));
    const ask = askIn(inst.id);
    await releaseAsk(app, ask.id);
    expect(show).toHaveBeenCalledExactlyOnceWith(app, expect.objectContaining({ id: ask.id }));
    expect(inst.send).not.toHaveBeenCalled();
  });

  it("插件机器人登记的渠道仍收到提问文本", async () => {
    const plugin = { manifest: { id: "example-plugin", name: "示例插件" }, channels: [], env: { settings: () => ({}) } } as unknown as LoadedPlugin;
    const send = vi.fn(async () => {});
    const channel = registerPluginChannel(app, plugin, { id: "chat", label: "示例渠道", maxLength: 4000, send });
    undo.push(() => channel.stop());
    const ask = askIn(channel.state.id);
    await releaseAsk(app, ask.id);
    expect(send).toHaveBeenCalledExactlyOnceWith({ chatId: "example-room", topicId: undefined }, askText(ask, app));
  });

  it.each(["web", "cli", "plugin:example", "example-unknown"])("%s 没有登记实例时不额外投递", async channel => {
    const send = vi.fn(async () => {});
    undo.push(registerThreadSender(channel, send));
    const ask = askIn(channel);
    await releaseAsk(app, ask.id);
    expect(send).not.toHaveBeenCalled();
    expect(all(app.db, "select id from messages where conversation_id = ?", ask.conversationId)).toEqual([]);
    expect(all(app.db, "select id from notifications")).toEqual([]);
  });
});

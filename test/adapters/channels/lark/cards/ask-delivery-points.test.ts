import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { askCard, registerLarkAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { askRenderers } from "../../../../../src/adapters/channels/lark/cards/renderers/index.ts";
import { registerBotReplies } from "../../../../../src/adapters/channels/lark/bot/replies.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { addAskSink, askText, createAsk, getAsk, LARK_SUGGESTION_FALLBACK_MS, releaseAsk, settleAsks, showSuggestions, uiLink } from "../../../../../src/kernel/asks/asks.ts";
import type { ChannelInstance, ChatAddress } from "../../../../../src/kernel/channels/contract.ts";
import { registerChannel } from "../../../../../src/kernel/channels/registry.ts";
import { deliverToThread, registerThreadSender } from "../../../../../src/kernel/agent/session/inbox.ts";
import { registerPluginChannel } from "../../../../../src/kernel/modules/plugins/catalog/channels.ts";
import type { LoadedPlugin } from "../../../../../src/kernel/modules/plugins/registry.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

describe("建议回退声明", () => {
  const app = testApp();
  const show = vi.fn(async () => true);
  const undo: (() => void)[] = [];
  let removeSink: () => void;
  beforeAll(() => {
    // Keep the run's real settle/show path; the channel's ask outlet is a stub.
    removeSink = addAskSink({ show });
    registerLarkAsks(app, () => "ou_owner");
  });
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => {
    vi.clearAllTimers(); vi.useRealTimers(); show.mockClear();
    for (const u of undo.splice(0).reverse()) u();
  });
  afterAll(() => { removeSink(); app.db.close(); });
  const instance = (id: string): ChannelInstance => ({
    id, provider: "example", label: "示例渠道", maxLength: 4000, caps: {}, notice: false,
    direct: () => null, send: vi.fn(async () => null),
  });
  const suggestion = (a: ReturnType<typeof testApp>, channel: string | null) => {
    const thread = channel ? createThread(a, { userId: "owner", channel, key: "example-room", spaceId: "personal" }) : null;
    const runId = `run_${crypto.randomUUID()}`;
    run(a.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "agent", "personal", "done", "项目 A", JSON.stringify({ conversationId: thread?.id }), new Date().toISOString());
    return createAsk(a, { userId: "owner", runId, kind: "suggestion", question: "继续项目 A？", options: [{ label: "继续" }] });
  };
  const expectFallback = async (a: ReturnType<typeof testApp>, channel: string | null, ms: number) => {
    const ask = suggestion(a, channel);
    await settleAsks(a, ask.runId!);
    await vi.advanceTimersByTimeAsync(ms > 0 ? ms - 1 : 0);
    if (ms > 0) {
      expect(show).not.toHaveBeenCalled();
      expect(getAsk(a, ask.id).shownAt).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(show).toHaveBeenCalledExactlyOnceWith(a, expect.objectContaining({ id: ask.id }));
    expect(getAsk(a, ask.id).shownAt).not.toBeNull();
  };

  it("主飞书保留 60 秒回退", async () => {
    undo.push(registerChannel(app, larkChannelInstance(app, "main")));
    await expectFallback(app, "lark", LARK_SUGGESTION_FALLBACK_MS);
  });
  it("旧出口登记后才注册的额外飞书保留 60 秒回退", async () => {
    undo.push(registerChannel(app, larkChannelInstance(app, "example-extra")));
    await expectFallback(app, "lark:example-extra", LARK_SUGGESTION_FALLBACK_MS);
  });
  it.each(["example-chat", "web", null])("%s 没有声明时回退为 4 秒", async channel => {
    if (channel === "example-chat") undo.push(registerChannel(app, instance(channel)));
    await expectFallback(app, channel, 4000);
  });
  it.each([1500, 0])("实例显式声明 %i 毫秒优先于旧飞书出口", async ms => {
    const inst = larkChannelInstance(app, "main");
    inst.suggestionFallbackMs = ms;
    undo.push(registerChannel(app, inst));
    await expectFallback(app, inst.id, ms);
  });
  it("非飞书的实例声明同样生效", async () => {
    const inst = instance("example-declared");
    inst.suggestionFallbackMs = 2500;
    undo.push(registerChannel(app, inst));
    await expectFallback(app, inst.id, 2500);
  });
  it.each([1700, 0])("未登记实例也可使用旧出口的 %i 毫秒声明", async ms => {
    undo.push(addAskSink({ show: async () => false,
      suggestionFallbackMs: (a, channel) => a === app && channel === "example-legacy" ? ms : undefined,
    }));
    await expectFallback(app, "example-legacy", ms);
  });
  it.each(["main", "example-extra"])("另一个 app 的飞书 %s 沿用旧出口的 60 秒回退", async bot => {
    const other = testApp();
    try {
      const inst = larkChannelInstance(other, bot);
      undo.push(registerChannel(other, inst));
      await expectFallback(other, inst.id, LARK_SUGGESTION_FALLBACK_MS);
    } finally { other.db.close(); }
  });
  it("回复已投递时立即展示，回退计时不重复展示", async () => {
    const ask = suggestion(app, "lark");
    await settleAsks(app, ask.runId!);
    await showSuggestions(app, ask.runId!);
    expect(show).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(LARK_SUGGESTION_FALLBACK_MS);
    expect(show).toHaveBeenCalledOnce();
  });
});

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

  it("飞书网页应用开启时，其他渠道的表单仍使用普通网页链接", async () => {
    app.config.webUrl = "https://omem.example.test";
    Object.assign(testLarkConfig(app), { appId: "cli_test", webApp: true });
    const inst = instance("example-text");
    undo.push(registerChannel(app, larkChannelInstance(app, "main")), registerChannel(app, inst));
    const thread = createThread(app, { userId: "owner", channel: inst.id, key: "example-room", spaceId: "personal" });
    const ask = createAsk(app, { userId: "owner", runId: null, conversationId: thread.id, question: "选哪种？",
      ui: { fields: [{ type: "text", id: "choice", label: "方案", required: false }] }, context: { held: true } });
    await releaseAsk(app, ask.id);
    expect(inst.send).toHaveBeenCalledWith(expect.anything(), expect.stringContaining(`在网页上填写：https://omem.example.test/#/ui/${ask.id}\n`), expect.anything());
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

describe("飞书的网页文字回退", () => {
  it("提问在线程发送，展示失败时改发主人私聊", async () => {
    const app = testApp();
    app.config.webUrl = "https://omem.example.test";
    Object.assign(testLarkConfig(app), { appId: "cli_test", webApp: true, ownerOpenId: "ou_owner" });
    const inst = larkChannelInstance(app, "main");
    const unregister = registerChannel(app, inst);
    const post = vi.fn(async (req: { data: { receive_id: string; content: string } }) => {
      if (req.data.receive_id === "oc_gone") throw new Error("230002 chat not found");
      return { code: 0, data: { message_id: "om_card" } };
    });
    const client = { im: { message: { create: post } } };
    setLarkClient(client);
    registerBotReplies(app, "main", client, "lark", testLarkConfig(app));
    try {
      const thread = (key: string) => createThread(app, { userId: "owner", channel: "lark", key, spaceId: "personal" });
      const original = thread("oc_project");
      const ask = createAsk(app, { userId: "owner", runId: null, conversationId: original.id, question: "选哪种？",
        ui: { fields: [{ type: "text", id: "choice", label: "方案", required: false }] }, context: { held: true } });
      expect(await deliverToThread(app, original.id, askText(ask, app), { ask: ask.id })).toBe(true);
      const view = "view1";
      const gone = thread("oc_gone");
      // A cached DM is not evidence of who can currently receive the text.
      run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_stale')");
      // Real views are backed by a specific user's run and thread. A view-shaped link is not an address.
      const runId = "run_owner";
      run(app.db, `insert into runs(id,kind,space_id,status,title,input,created_at,user_id,identity_id,beneficiary_id,trigger_by)
        values(?, 'ask','personal','done','项目 A',?,?,'owner','owner','owner','user:owner')`, runId, JSON.stringify({ conversationId: gone.id }), new Date().toISOString());
      run(app.db, `insert into ui_views(id,run_id,conversation_id,user_id,components,created_at) values(?,?,?,'owner','[]',?)`, view, runId, gone.id, new Date().toISOString());
      const display = `[在网页上查看](${uiLink(app, view)})`;
      expect(await deliverToThread(app, gone.id, display, { view })).toBe(true);
      expect(post.mock.calls.map(([r]) => r.data.receive_id)).toEqual(["oc_project", "oc_gone", "ou_owner"]);
      expect(post.mock.calls[2][0].data.content).toContain("改发在这里");
      const links = post.mock.calls.map(([r]) => r.data.content.replaceAll(ask.id, "ask1").match(/https:\/\/applink[^"\\\s)]+/)?.[0]);
      expect(links).toMatchInlineSnapshot(`
        [
          "https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1",
          "https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fview1",
          "https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fview1",
        ]
      `);
      expect(all<{ text: string; meta: string }>(app.db, "select text, meta from messages where conversation_id=?", gone.id))
        .toMatchObject([{ text: "[在网页上查看](https://omem.example.test/#/ui/view1)", meta: expect.stringContaining('"fallback":"owner-chat"') }]);

      inst.workLink = undefined;
      post.mockClear();
      expect(await deliverToThread(app, original.id, askText(ask, app), { ask: ask.id })).toBe(true);
      expect(await deliverToThread(app, gone.id, display, { view })).toBe(true);
      expect(post.mock.calls[0][0].data.content).toContain(`在网页上填写：https://omem.example.test/#/ui/${ask.id}`);
      expect(post.mock.calls[2][0].data.content).toContain("[在网页上查看](https://omem.example.test/#/ui/view1)");

      // Recheck every cross-audience attempt. The first send still goes to the intended thread;
      // rejection preserves the record but never makes a second post to the administrator.
      const refused = async (id: string, meta: Record<string, unknown>) => {
        post.mockClear();
        expect(await deliverToThread(app, id, "仅留在原会话", meta)).toBe(false);
        expect(post.mock.calls.map(([r]) => r.data.receive_id)).toEqual(["oc_gone"]);
        expect(all<{ text: string }>(app.db, "select text from messages where conversation_id=? and text=?", id, "仅留在原会话").length).toBeGreaterThan(0);
      };
      // Missing or crossed record, origin-free message, archived/rotated binding.
      await refused(gone.id, { view: "unknown" });
      await refused(gone.id, {});
      await refused(gone.id, { view, viewRunId: "another" });
      await refused(gone.id, { ask: ask.id });
      testLarkConfig(app).ownerOpenId = "ou_changed";
      await refused(gone.id, { view });
      testLarkConfig(app).ownerOpenId = "ou_owner";
      run(app.db, "update ui_views set user_id='member-a' where id=?", view);
      await refused(gone.id, { view });
      run(app.db, "update ui_views set user_id='owner' where id=?", view);
      run(app.db, "update runs set identity_id='member-a' where id=?", runId);
      await refused(gone.id, { view });
      run(app.db, "update runs set identity_id='owner', trigger_by='lark:guest' where id=?", runId);
      await refused(gone.id, { view });
      run(app.db, "update runs set trigger_by='user:owner' where id=?", runId);
      const member = createThread(app, { userId: "member-a", channel: "lark", key: "oc_gone", spaceId: "personal" });
      await refused(member.id, { view });
      const pending = createAsk(app, { userId: "owner", runId: null, conversationId: gone.id, question: "继续吗？", context: { held: true } });
      post.mockClear();
      expect(await deliverToThread(app, gone.id, askText(pending, app), { ask: pending.id })).toBe(true);
      expect(post.mock.calls.map(([r]) => r.data.receive_id)).toEqual(["oc_gone", "ou_owner"]);
      await refused(gone.id, { ask: pending.id, view: "unknown" });
      run(app.db, "update asks set context=? where id=?", JSON.stringify({ answerPolicy: { users: [], decision: { action: "identity.use", ownerId: "member-a" } } }), pending.id);
      await refused(gone.id, { ask: pending.id });
      run(app.db, "update asks set status='cancelled' where id=?", pending.id);
      await refused(gone.id, { ask: pending.id });
      addMessage(app, gone.id, "user", "成员的请求", null, { userId: "member-a", larkSenderId: "ou_member" });
      await refused(gone.id, { view });
    } finally {
      unregister();
      registerThreadSender("lark", async () => {})();
      setLarkClient(null);
      app.db.close();
    }
  });
});

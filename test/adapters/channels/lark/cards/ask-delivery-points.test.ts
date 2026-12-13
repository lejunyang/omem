import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { askCard, registerLarkAsks } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { askRenderers } from "../../../../../src/adapters/channels/lark/cards/renderers/index.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import type { ChatAddress } from "../../../../../src/kernel/channels/contract.ts";
import { testApp } from "../../../../helpers.ts";

describe("提问投递和飞书渲染表", () => {
  const app = testApp();
  const post = vi.fn(async (_request: { data: { content: string } }) => ({ code: 0, data: { message_id: "om_card" } }));
  beforeAll(() => {
    app.config.notify.quietStart = app.config.notify.quietEnd = 0;
    registerLarkAsks(app, () => "ou_owner");
    setLarkClient({ im: { message: { create: post, patch: async () => ({ code: 0 }) } } });
  });
  afterEach(() => { askRenderers.clear(); post.mockClear(); });
  afterAll(() => { setLarkClient(null); app.db.close(); });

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

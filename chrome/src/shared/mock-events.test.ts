import { afterEach, expect, it, vi } from "vitest";
import { subscribeMockEvents } from "./mock-events";

const endpoint = { base: "https://omem.example.test/api/peers/test", origin: "https://omem.example.test", web: null, token: "test-token" };
afterEach(() => vi.unstubAllGlobals());

it("订阅复用设备连接的令牌，跨分块读取多帧和中文，忽略心跳及无关事件", async () => {
  const proposal = { type: "changed", entity: "mock-proposal", id: "新集", spaceId: "demo", proposalId: "mp1", runId: "run1" };
  const event = { type: "conversation", conversationId: "chat1" };
  const bytes = new TextEncoder().encode(`: connected\r\n\r\ndata: {"type":"work"}\n\ndata: ${JSON.stringify(proposal)}\r\n\r\ndata: ${JSON.stringify(event)}\n\n`);
  const stream = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const fetcher = vi.fn().mockResolvedValue(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetcher);
  const onEvent = vi.fn();
  const signal = new AbortController().signal;
  const subscription = await subscribeMockEvents(endpoint, onEvent, signal);
  expect(fetcher).toHaveBeenCalledWith(endpoint.base + "/api/events", expect.objectContaining({
    headers: expect.objectContaining({ authorization: "Bearer test-token" }), credentials: "omit", signal
  }));
  await subscription.done;
  expect(onEvent.mock.calls).toEqual([[proposal], [event]]);
});

it("未登录时不发请求，服务器拒绝订阅时返回状态码", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetcher);
  const signal = new AbortController().signal;
  await expect(subscribeMockEvents({ ...endpoint, token: "" }, vi.fn(), signal)).rejects.toMatchObject({ status: 401 });
  expect(fetcher).not.toHaveBeenCalled();
  await expect(subscribeMockEvents(endpoint, vi.fn(), signal)).rejects.toMatchObject({ status: 403 });
});

it("切换连接时中止订阅，同一分块里剩余的旧连接事件也停止分发", async () => {
  const signal = new AbortController();
  const frame = 'data: {"type":"conversation","conversationId":"chat1"}\n\n';
  const fetcher = vi.fn().mockResolvedValue(new Response(frame + frame, { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetcher);
  const onEvent = vi.fn(() => signal.abort());
  const sub = await subscribeMockEvents(endpoint, onEvent, signal.signal);
  await sub.done;
  expect(onEvent).toHaveBeenCalledTimes(1);
});

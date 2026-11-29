import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BODY_LIMIT } from "../shared/recording.ts";
import { HOOK_EVENT_BODY, HOOK_EVENT_RECORDING, parseHookBody } from "../shared/page-hook-protocol.ts";
import { BODY_READ_LIMIT, BODY_READ_TIMEOUT_MS, createBodyTap, readResponseBody } from "./hook-bodies.ts";

const response = (body = '{"ok":true}', type = "application/json") => new Response(body, { headers: { "content-type": type } });
const url = "https://example.test/api";
let document: EventTarget;
const state = (tapBodies: boolean, sessionId = "record-1") => document.dispatchEvent(new CustomEvent(HOOK_EVENT_RECORDING, { detail: JSON.stringify({ tapBodies, sessionId: tapBodies ? sessionId : null }) }));
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => { document = new EventTarget(); vi.stubGlobal("document", document); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("响应流读取", () => {
  it("累计到 512K 取消，正文最多 BODY_LIMIT，标出截断", async () => {
    let read = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { read += 64 * 1024; controller.enqueue(new Uint8Array(64 * 1024).fill(120)); }, cancel
    }, { highWaterMark: 0 });
    const result = await readResponseBody(new Response(stream), new AbortController().signal);
    expect(read).toBe(BODY_READ_LIMIT);
    expect(cancel).toHaveBeenCalledOnce();
    expect(result).toEqual({ body: "x".repeat(BODY_LIMIT), truncated: true });
  });

  it("保留跨 chunk 的 UTF-8，完成的短正文不截断", async () => {
    const bytes = new TextEncoder().encode('{"名字":"示例"}');
    const stream = new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 4)); c.enqueue(bytes.slice(4)); c.close(); } });
    expect(await readResponseBody(new Response(stream), new AbortController().signal)).toEqual({ body: '{"名字":"示例"}', truncated: false });
  });

  it("32K 到 512K 之间的完整正文仍标截断", async () => {
    expect(await readResponseBody(response("x".repeat(BODY_LIMIT + 1)), new AbortController().signal)).toEqual({ body: "x".repeat(BODY_LIMIT), truncated: true });
  });

  it("五秒还没结束的流取消并丢弃，停止录制也取消", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const pending = readResponseBody(new Response(new ReadableStream({ cancel })), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(BODY_READ_TIMEOUT_MS);
    expect(await pending).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const second = readResponseBody(new Response(new ReadableStream({ cancel })), controller.signal);
    controller.abort();
    expect(await second).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

describe("共用钩子的采集开关", () => {
  it("没录时不 clone，正文在后台慢读，原响应可立即读取", async () => {
    const tap = createBodyTap();
    const original = response();
    const clone = vi.spyOn(original, "clone");
    tap.fetch(original, "GET", url, 1, false);
    expect(clone).not.toHaveBeenCalled();
    state(true);
    const events: unknown[] = [];
    document.addEventListener(HOOK_EVENT_BODY, e => events.push(parseHookBody((e as CustomEvent).detail)));
    tap.fetch(original, "GET", url, 2, true);
    expect(clone).toHaveBeenCalledOnce();
    expect(await original.text()).toBe('{"ok":true}');
    await tick();
    expect(events).toEqual([expect.objectContaining({ sessionId: "record-1", body: '{"ok":true}', mocked: true })]);
    state(false);
    const next = response();
    const nextClone = vi.spyOn(next, "clone");
    tap.fetch(next, "GET", url, 3, false);
    expect(nextClone).not.toHaveBeenCalled();
  });

  it.each(["text/event-stream", "image/png", "text/css", "text/javascript", "application/octet-stream"])("跳过 %s，不 clone", type => {
    const tap = createBodyTap(); state(true);
    const original = response("data", type);
    const clone = vi.spyOn(original, "clone");
    tap.fetch(original, "GET", url, 1, false);
    expect(clone).not.toHaveBeenCalled();
  });

  it.each(["application/json", "text/plain", "application/graphql-response+json", "application/graphql", "application/xml"])("采集 %s", async type => {
    const tap = createBodyTap(); state(true);
    const original = response("data", type);
    const clone = vi.spyOn(original, "clone");
    tap.fetch(original, "GET", url, 1, false);
    expect(clone).toHaveBeenCalledOnce();
    await original.text(); await tick();
  });

  it("opaque 响应不 clone；停止后在读的正文不发送", async () => {
    const tap = createBodyTap(); state(true);
    const opaque = response(); Object.defineProperty(opaque, "type", { value: "opaque" });
    const clone = vi.spyOn(opaque, "clone"); tap.fetch(opaque, "GET", url, 1, false);
    expect(clone).not.toHaveBeenCalled();
    const emit = vi.fn(); document.addEventListener(HOOK_EVENT_BODY, emit);
    const original = response(); tap.fetch(original, "GET", url, 2, false);
    state(false); state(true);
    await original.text(); await tick();
    expect(emit).not.toHaveBeenCalled();
  });

  it.each(["", "text", "json", "blob", "arraybuffer", "document"])("XHR %s 只在 loadend 采符合类型的正文", responseType => {
    const tap = createBodyTap(); state(true);
    const xhr = Object.assign(new EventTarget(), { status: 200, responseType, responseText: '{"ok":true}', response: { ok: true }, getResponseHeader: () => "application/json" });
    const events: unknown[] = []; document.addEventListener(HOOK_EVENT_BODY, e => events.push(parseHookBody((e as CustomEvent).detail)));
    tap.xhr(xhr as unknown as XMLHttpRequest, "POST", url, 1, () => true);
    expect(events).toHaveLength(0); xhr.dispatchEvent(new Event("loadend"));
    expect(events).toHaveLength(["", "text", "json"].includes(responseType) ? 1 : 0);
    if (events.length) expect(events[0]).toMatchObject({ type: "XHR", body: '{"ok":true}', mocked: true });
  });

  it("停止后取消 XHR 监听，接着录也不接旧正文", () => {
    const tap = createBodyTap(); state(true);
    const xhr = Object.assign(new EventTarget(), { status: 200, responseType: "text", responseText: "data", getResponseHeader: () => "text/plain" });
    const emit = vi.fn(); document.addEventListener(HOOK_EVENT_BODY, emit);
    tap.xhr(xhr as unknown as XMLHttpRequest, "GET", url, 1, () => false);
    state(false); state(true); xhr.dispatchEvent(new Event("loadend")); expect(emit).not.toHaveBeenCalled();
  });
});

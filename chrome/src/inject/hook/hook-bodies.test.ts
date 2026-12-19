import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BODY_LIMIT } from "../../shared/recording/recording.ts";
import { HOOK_EVENT_BODY, HOOK_EVENT_RECORDING, parseHookBody } from "../../shared/network/page-hook-protocol.ts";
import { BODY_READ_LIMIT, BODY_READ_TIMEOUT_MS, PENDING_BODY_BYTES, PENDING_TAP_LIMIT, createBodyTap, readResponseBody } from "./hook-bodies.ts";

const response = (body = '{"ok":true}', type = "application/json") => new Response(body, { headers: { "content-type": type } });
const url = "https://example.test/api";
let document: EventTarget;
const state = (tapBodies: boolean, sessionId = "record-1", since = 0) => document.dispatchEvent(new CustomEvent(HOOK_EVENT_RECORDING, { detail: JSON.stringify({ tapBodies, sessionId: tapBodies ? sessionId : null, since: tapBodies ? since : null }) }));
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
  const makeXhr = () => {
    const xhr = Object.assign(new EventTarget(), { status: 200, responseType: "text", getResponseHeader: () => "application/json" });
    const body = vi.fn(() => '{"ok":true}');
    Object.defineProperty(xhr, "responseText", { get: body });
    return { xhr: xhr as unknown as XMLHttpRequest, body };
  };

  it.each([["之前", false], ["之后", true]] as const)("首屏 XHR 先 send，状态回包在 loadend %s 时仍按区间采集", (_when, completedFirst) => {
    const tap = createBodyTap();
    const { xhr, body } = makeXhr();
    const events: unknown[] = [];
    document.addEventListener(HOOK_EVENT_BODY, e => events.push(parseHookBody((e as CustomEvent).detail)));
    tap.xhr(xhr, "GET", url, 100, () => true);
    if (completedFirst) xhr.dispatchEvent(new Event("loadend"));
    expect(body).not.toHaveBeenCalled();
    state(true, "record-1", 50);
    if (!completedFirst) {
      expect(body).not.toHaveBeenCalled();
      xhr.dispatchEvent(new Event("loadend"));
    }
    expect(body).toHaveBeenCalledOnce();
    expect(events).toEqual([expect.objectContaining({ at: 100, body: '{"ok":true}', mocked: true })]);
  });

  it.each([false, true])("初次确认关闭或请求早于录制起点时不读正文：%s", inactive => {
    const tap = createBodyTap();
    const { xhr, body } = makeXhr();
    const remove = vi.spyOn(xhr, "removeEventListener");
    tap.xhr(xhr, "GET", url, 100, () => false);
    xhr.dispatchEvent(new Event("loadend"));
    state(!inactive, "record-1", 200);
    expect(body).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("loadend", expect.any(Function));
    state(true, "record-1", 0);
    expect(body).not.toHaveBeenCalled();
  });

  it("关闭录制的握手不会取消首屏诊断，读完整 JSON 且不再克隆原响应", async () => {
    const diagnose = vi.fn();
    const tap = createBodyTap(undefined, undefined, false, diagnose);
    const { xhr } = makeXhr();
    const text = JSON.stringify({ data: "长".repeat(BODY_LIMIT), ok: false });
    const original = response(text);
    const clone = vi.spyOn(original, "clone");
    const recorded = vi.fn();
    document.addEventListener(HOOK_EVENT_BODY, recorded);
    tap.xhr(xhr, "GET", url, 1, () => false);
    tap.fetch(original, "GET", url, 2, false);
    state(false);
    xhr.dispatchEvent(new Event("loadend"));
    expect(await original.text()).toBe(text);
    await vi.waitFor(() => expect(diagnose).toHaveBeenCalledTimes(2));
    expect(clone).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ type: "Fetch", body: text, truncated: false }));
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ type: "XHR", body: '{"ok":true}' }));
    expect(recorded).not.toHaveBeenCalled();
  });

  it("同时录制和诊断只读一次，录制仍按原上限截短", async () => {
    const diagnose = vi.fn();
    const tap = createBodyTap(undefined, undefined, false, diagnose);
    state(true);
    const text = JSON.stringify({ data: "a".repeat(BODY_LIMIT) });
    const original = response(text);
    const clone = vi.spyOn(original, "clone");
    const recorded = vi.fn();
    document.addEventListener(HOOK_EVENT_BODY, e => recorded(parseHookBody((e as CustomEvent).detail)));
    tap.fetch(original, "GET", url, 2, false);
    await vi.waitFor(() => expect(diagnose).toHaveBeenCalledOnce());
    expect(clone).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ body: text, truncated: false }));
    expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ body: text.slice(0, BODY_LIMIT), truncated: true }));
  });

  it("已确认未录时不装监听，开始或接着录不会补旧 XHR", () => {
    const tap = createBodyTap(); state(false);
    const { xhr, body } = makeXhr();
    const add = vi.spyOn(xhr, "addEventListener");
    tap.xhr(xhr, "GET", url, 100, () => false);
    expect(add).not.toHaveBeenCalled();
    state(true, "record-1", 50);
    xhr.dispatchEvent(new Event("loadend"));
    expect(body).not.toHaveBeenCalled();
    state(false);
    state(true, "record-1", 200);
    tap.xhr(xhr, "GET", url, 150, () => false);
    xhr.dispatchEvent(new Event("loadend"));
    expect(body).not.toHaveBeenCalled();
  });

  it("待确认 XHR 数量有界，五秒无回包清理监听且不补采", async () => {
    vi.useFakeTimers();
    const tap = createBodyTap();
    const pending = Array.from({ length: PENDING_TAP_LIMIT }, () => makeXhr());
    for (const { xhr } of pending) tap.xhr(xhr, "GET", url, 100, () => false);
    const extra = makeXhr();
    const add = vi.spyOn(extra.xhr, "addEventListener");
    tap.xhr(extra.xhr, "GET", url, 100, () => false);
    expect(add).not.toHaveBeenCalled();
    const remove = vi.spyOn(pending[0].xhr, "removeEventListener");
    await vi.advanceTimersByTimeAsync(BODY_READ_TIMEOUT_MS);
    expect(remove).toHaveBeenCalledWith("loadend", expect.any(Function));
    state(true, "record-1", 50);
    for (const { xhr, body } of [...pending, extra]) {
      xhr.dispatchEvent(new Event("loadend"));
      expect(body).not.toHaveBeenCalled();
    }
    const next = makeXhr();
    tap.xhr(next.xhr, "GET", url, 100, () => false);
    next.xhr.dispatchEvent(new Event("loadend"));
    expect(next.body).toHaveBeenCalledOnce();
  });

  it("停止清理初次握手保留的 XHR，接着录不接上一段正文", () => {
    const tap = createBodyTap();
    const { xhr, body } = makeXhr();
    const remove = vi.spyOn(xhr, "removeEventListener");
    tap.xhr(xhr, "GET", url, 100, () => false);
    state(true, "record-1", 50);
    state(false);
    expect(remove).toHaveBeenCalledWith("loadend", expect.any(Function));
    state(true, "record-1", 200);
    xhr.dispatchEvent(new Event("loadend"));
    expect(body).not.toHaveBeenCalled();
  });

  it("初始化完成后的 XHR 沿用原范围，不受握手数量上限限制", () => {
    const tap = createBodyTap(); state(true);
    const pending = Array.from({ length: PENDING_TAP_LIMIT + 1 }, () => makeXhr());
    for (const { xhr } of pending) tap.xhr(xhr, "GET", url, 100, () => false);
    for (const { xhr, body } of pending) {
      xhr.dispatchEvent(new Event("loadend"));
      expect(body).toHaveBeenCalledOnce();
    }
  });

  it.each([false, true])("首屏 fetch 在读取完成之前 / 之后确认录制：完成在先 %s", async completedFirst => {
    const tap = createBodyTap();
    const original = response();
    const cloned = original.clone();
    const clone = vi.spyOn(original, "clone").mockReturnValue(cloned);
    const reader = vi.spyOn(cloned.body!, "getReader");
    const events: unknown[] = [];
    document.addEventListener(HOOK_EVENT_BODY, e => events.push(parseHookBody((e as CustomEvent).detail)));
    tap.fetch(original, "GET", url, 100, true);
    expect(clone).toHaveBeenCalledOnce();
    if (completedFirst) {
      expect(await original.text()).toBe('{"ok":true}');
      await vi.waitFor(() => expect(cloned.body!.locked).toBe(false));
    }
    expect(events).toHaveLength(0);
    state(true, "record-1", 50);
    if (!completedFirst) expect(await original.text()).toBe('{"ok":true}');
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(reader).toHaveBeenCalledOnce();
    expect(events[0]).toMatchObject({ type: "Fetch", sessionId: "record-1", at: 100, body: '{"ok":true}', mocked: true });
  });

  it.each([false, true])("待确认 fetch 确认关闭或早于区间时取消，之后不补采：%s", inactive => {
    const tap = createBodyTap();
    const original = response();
    const cancel = vi.fn();
    const clone = vi.spyOn(original, "clone").mockReturnValue(new Response(new ReadableStream({ cancel })));
    const emit = vi.fn(); document.addEventListener(HOOK_EVENT_BODY, emit);
    tap.fetch(original, "GET", url, 100, false);
    expect(clone).toHaveBeenCalledOnce();
    state(!inactive, "record-1", 200);
    expect(cancel).toHaveBeenCalledOnce();
    state(true, "record-1", 0);
    expect(emit).not.toHaveBeenCalled();
  });

  it("已读完的待确认 fetch 在关闭后释放材料，重新开启不补采", async () => {
    const tap = createBodyTap();
    const original = response();
    const cloned = original.clone();
    vi.spyOn(original, "clone").mockReturnValue(cloned);
    const emit = vi.fn(); document.addEventListener(HOOK_EVENT_BODY, emit);
    tap.fetch(original, "GET", url, 100, false);
    await original.text();
    await vi.waitFor(() => expect(cloned.body!.locked).toBe(false));
    state(false); state(true, "record-1", 50);
    expect(emit).not.toHaveBeenCalled();
  });

  it("待确认 fetch 五秒超时取消流、丢掉已读材料，释放预算后仍可接收新请求", async () => {
    vi.useFakeTimers();
    const tap = createBodyTap();
    const original = response();
    const cancel = vi.fn();
    vi.spyOn(original, "clone").mockReturnValue(new Response(new ReadableStream({ cancel })));
    const emit = vi.fn(); document.addEventListener(HOOK_EVENT_BODY, emit);
    tap.fetch(original, "GET", url, 100, false);
    const completed = response(); tap.fetch(completed, "GET", url, 100, false);
    await completed.text();
    await vi.advanceTimersByTimeAsync(BODY_READ_TIMEOUT_MS);
    expect(cancel).toHaveBeenCalledOnce();
    state(true, "record-1", 50);
    expect(emit).not.toHaveBeenCalled();
    const next = response(); tap.fetch(next, "GET", url, 100, false);
    await next.text();
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledOnce();
  });

  it("待确认 fetch 按每份读取上限预留总字节，完成材料等确认期间也占预算", async () => {
    const tap = createBodyTap();
    const originals = Array.from({ length: PENDING_BODY_BYTES / BODY_READ_LIMIT }, () => response());
    const clones = originals.map(original => vi.spyOn(original, "clone"));
    for (const original of originals) tap.fetch(original, "GET", url, 100, false);
    await Promise.all(originals.map(original => original.text()));
    const extra = response(); const extraClone = vi.spyOn(extra, "clone");
    tap.fetch(extra, "GET", url, 100, false);
    expect(clones.every(clone => clone.mock.calls.length === 1)).toBe(true);
    expect(extraClone).not.toHaveBeenCalled();
    state(false);
    const off = response(); const offClone = vi.spyOn(off, "clone");
    tap.fetch(off, "GET", url, 100, false);
    expect(offClone).not.toHaveBeenCalled();
  });

  it("fetch 和 XHR 共用待确认个数，超时统一释放监听和字节预算", async () => {
    vi.useFakeTimers();
    const tap = createBodyTap();
    const xhrs = Array.from({ length: PENDING_TAP_LIMIT - 1 }, () => makeXhr());
    for (const { xhr } of xhrs) tap.xhr(xhr, "GET", url, 100, () => false);
    const original = response(); const clone = vi.spyOn(original, "clone");
    tap.fetch(original, "GET", url, 100, false);
    const extra = response(); const extraClone = vi.spyOn(extra, "clone");
    tap.fetch(extra, "GET", url, 100, false);
    expect(clone).toHaveBeenCalledOnce(); expect(extraClone).not.toHaveBeenCalled();
    const extraXhr = makeXhr(); const add = vi.spyOn(extraXhr.xhr, "addEventListener");
    tap.xhr(extraXhr.xhr, "GET", url, 100, () => false);
    expect(add).not.toHaveBeenCalled();
    await original.text();
    await vi.advanceTimersByTimeAsync(BODY_READ_TIMEOUT_MS);
    tap.fetch(extra, "GET", url, 100, false);
    expect(extraClone).toHaveBeenCalledOnce();
    state(false);
    for (const { xhr, body } of xhrs) { xhr.dispatchEvent(new Event("loadend")); expect(body).not.toHaveBeenCalled(); }
  });

  it("待确认首屏大 fetch 立即限量读取，原响应保持完整", async () => {
    const tap = createBodyTap();
    const original = response("x".repeat(BODY_READ_LIMIT * 2));
    const events: unknown[] = [];
    document.addEventListener(HOOK_EVENT_BODY, e => events.push(parseHookBody((e as CustomEvent).detail)));
    tap.fetch(original, "GET", url, 100, false);
    expect((await original.text()).length).toBe(BODY_READ_LIMIT * 2);
    expect(events).toHaveLength(0);
    state(true, "record-1", 50);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ body: "x".repeat(BODY_LIMIT), truncated: true });
  });

  it("没录时不 clone，正文在后台慢读，原响应可立即读取", async () => {
    const tap = createBodyTap(); state(false);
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
    const tap = createBodyTap();
    const original = response("data", type);
    const clone = vi.spyOn(original, "clone");
    tap.fetch(original, "GET", url, 1, false);
    state(true); tap.fetch(original, "GET", url, 1, false);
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

import { gateBody, type HookGate } from "./hook-gate.ts";
import type { MockRule } from "../shared/mock-rules.ts";
import type { HeaderPair } from "../shared/network.ts";
import type { MockScriptOutput } from "../shared/mock-script.ts";
import type { BodyTap } from "./hook-bodies.ts";
import type { HookEngine } from "./hook-mock-engine.ts";
import { absoluteUrl, type Remember, type Candidates, type MockFor } from "./hook-request.ts";

interface XhrMeta {
  method: string;
  url: string;
  async: boolean;
  headers: Record<string, string>;
  mocked: boolean;
}

/**
 * XHR 只在命中候选规则时接管：用一个内部的原生 XHR 真正发请求，拿到结果算出 Mock，
 * 再在页面持有的那个 XHR 实例上覆盖 readyState / status / response 等只读属性并派发事件。
 * 没有候选规则的请求完全走原生实现。同步 XHR 不接管。
 */
export function patchXhr(remember: Remember, candidatesFor: Candidates, mockFor: MockFor, tap: BodyTap, engine: HookEngine, mark: Remember, nativeFetch: typeof fetch, gate: HookGate): void {
  const Xhr = window.XMLHttpRequest;
  if (typeof Xhr !== "function") return;
  const metas = new WeakMap<XMLHttpRequest, XhrMeta>();
  const controllers = new WeakMap<XMLHttpRequest, AbortController>();
  const inners = new WeakMap<XMLHttpRequest, XMLHttpRequest>();
  const { open, send, setRequestHeader, abort } = Xhr.prototype;

  // 用 arguments 原样转交：两参数调用时不能补成五个参数（user/password 传 undefined 会被当成显式凭据）。
  Xhr.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL) {
    const async = arguments.length < 3 || arguments[2] !== false;
    controllers.get(this)?.abort();
    // 同一个 XHR 对象可以再次 open。移除上一次模拟的实例属性，交还给浏览器原型。
    if (metas.has(this)) {
      for (const key of ["readyState", "status", "statusText", "responseURL", "responseText", "response", "getAllResponseHeaders", "getResponseHeader"]) {
        Reflect.deleteProperty(this, key);
      }
      inners.delete(this);
    }
    metas.set(this, { method: String(method).toUpperCase(), url: absoluteUrl(url), async, headers: {}, mocked: false });
    // eslint-disable-next-line prefer-rest-params
    return (open as (...args: unknown[]) => void).apply(this, Array.from(arguments));
  } as typeof Xhr.prototype.open;

  Xhr.prototype.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const meta = metas.get(this);
    if (meta) meta.headers[name] = value;
    return setRequestHeader.call(this, name, value);
  };

  Xhr.prototype.abort = function (this: XMLHttpRequest) {
    const controller = controllers.get(this);
    if (controller) { controller.abort(); return; }
    const inner = inners.get(this);
    if (inner) {
      inner.abort();
      return;
    }
    return abort.call(this);
  };

  Xhr.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = metas.get(this);
    if (!meta) return send.call(this, body);
    const tapRequest = () => tap.xhr(this, meta.method, meta.url, Date.now(), () => meta.mocked, typeof body === "string" ? body : undefined);
    if (!meta.async) {
      if (gate.needed(meta.method, meta.url)) { gate.unsupported("sync-xhr"); finishError(this, "error"); throw new Error("助手任务内的同步 XHR 无法等待审批，请求未发送"); }
      tapRequest(); return send.call(this, body);
    }
    remember(meta.method, meta.url);
    const xhr = this;
    const controller = new AbortController();
    const started = performance.now();
    let timedOut = false;
    const stopped = () => {
      if (metas.get(xhr) === meta) finishError(xhr, timedOut ? "timeout" : "abort");
    };
    function release() {
      controller.signal.removeEventListener("abort", stopped);
      if (controllers.get(xhr) === controller) controllers.delete(xhr);
    }
    controllers.set(xhr, controller);
    controller.signal.addEventListener("abort", stopped, { once: true });
    const authorize = async () => {
      if (gate.needed(meta.method, meta.url)) await gate.before({ method: meta.method, url: meta.url,
        ...await gateBody(body), contentType: Object.entries(meta.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] }, controller.signal);
      controller.signal.throwIfAborted(); tapRequest();
      return candidatesFor(meta.url);
    };
    void authorize().then(async candidates => {
      if (controller.signal.aborted) { release(); return; }
      const request = { ...meta, body: typeof body === "string" ? body : "" };
      const entry = engine.active() && engine.match(request);
      if (entry) {
        const timer = xhr.timeout ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, Math.max(0, xhr.timeout - (performance.now() - started))) : undefined;
        try {
          const { response, mocked, patchMiss } = await engine.execute(entry, request, () => nativeFetch(meta.url, {
            method: meta.method, headers: meta.headers, body: body as BodyInit | null,
            credentials: xhr.withCredentials ? "include" : "same-origin", signal: controller.signal,
          }), controller.signal);
          const bytes = await response.arrayBuffer();
          controller.signal.throwIfAborted();
          meta.mocked = mocked;
          if (mocked) mark(meta.method, meta.url);
          const result = { status: response.status, headers: Object.fromEntries(response.headers), body: new TextDecoder().decode(bytes) };
          release();
          engine.report(entry, request, true, patchMiss);
          finish(xhr, response.statusText, response.url, result, bytes);
        } catch {
          engine.report(entry, request, false, !controller.signal.aborted && entry.variant.patch !== undefined);
          if (!controller.signal.aborted) finishError(xhr, "error");
        } finally { clearTimeout(timer); release(); }
        return;
      }
      release();
      if (!candidates.length) {
        send.call(xhr, body);
        return;
      }
      takeOver(xhr, meta, candidates, body);
    }).catch(error => {
      release();
      if (!controller.signal.aborted) { finishError(xhr, "error"); xhr.dispatchEvent(new CustomEvent("omem:request-denied", { detail: String(error) })); }
    });
  };

  function takeOver(xhr: XMLHttpRequest, meta: XhrMeta, candidates: MockRule[], body?: Document | XMLHttpRequestBodyInit | null): void {
    const inner = new Xhr();
    inners.set(xhr, inner);
    open.call(inner, meta.method, meta.url, true);
    for (const [name, value] of Object.entries(meta.headers)) setRequestHeader.call(inner, name, value);
    inner.withCredentials = xhr.withCredentials;
    inner.timeout = xhr.timeout;
    // 内部统一按文本取，Mock 算完后再按页面要求的 responseType 转换。
    const forward = (type: string) => () => {
      Object.defineProperty(xhr, "readyState", { configurable: true, get: () => 4 });
      Object.defineProperty(xhr, "status", { configurable: true, get: () => 0 });
      xhr.dispatchEvent(new Event("readystatechange"));
      xhr.dispatchEvent(new ProgressEvent(type));
      xhr.dispatchEvent(new ProgressEvent("loadend"));
    };
    inner.addEventListener("error", forward("error"));
    inner.addEventListener("timeout", forward("timeout"));
    inner.addEventListener("abort", forward("abort"));
    inner.addEventListener("load", () => {
      const headers = parseRawHeaders(inner.getAllResponseHeaders());
      void mockFor(
        candidates,
        { method: meta.method, url: meta.url, headers: meta.headers, body: typeof body === "string" ? body : "" },
        { status: inner.status, headers, readBody: async () => inner.responseText }
      )
        .catch(() => null)
        .then((result) => {
          meta.mocked = !!result;
          finish(xhr, inner.statusText, inner.responseURL, result ?? { status: inner.status, headers: Object.fromEntries(headers.map((h) => [h.name, h.value])), body: inner.responseText });
        });
    });
    send.call(inner, body as XMLHttpRequestBodyInit | null);
  }

  function finishError(xhr: XMLHttpRequest, event: string) {
    for (const [key, value] of Object.entries({ readyState: 4, status: 0, statusText: "", response: null, responseText: "", responseURL: "" })) {
      Object.defineProperty(xhr, key, { configurable: true, get: () => value });
    }
    xhr.dispatchEvent(new Event("readystatechange"));
    xhr.dispatchEvent(new ProgressEvent(event));
    xhr.dispatchEvent(new ProgressEvent("loadend"));
  }

  function finish(xhr: XMLHttpRequest, statusText: string, url: string, result: MockScriptOutput, bytes?: ArrayBuffer): void {
    const headerLines = Object.entries(result.headers).map(([name, value]) => `${name.toLowerCase()}: ${value}`);
    const lookup = new Map(Object.entries(result.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const define = (key: string, value: unknown) => Object.defineProperty(xhr, key, { configurable: true, get: () => value });
    define("readyState", 4);
    define("status", result.status);
    define("statusText", statusText);
    define("responseURL", url);
    define("responseText", result.body);
    define("response", bytes && xhr.responseType === "arraybuffer" ? bytes : bytes && xhr.responseType === "blob" ? new Blob([bytes], { type: lookup.get("content-type") }) : convertBody(result.body, xhr.responseType, lookup.get("content-type") ?? ""));
    Object.defineProperty(xhr, "getAllResponseHeaders", { configurable: true, value: () => headerLines.join("\r\n") + (headerLines.length ? "\r\n" : "") });
    Object.defineProperty(xhr, "getResponseHeader", { configurable: true, value: (name: string) => lookup.get(String(name).toLowerCase()) ?? null });
    xhr.dispatchEvent(new Event("readystatechange"));
    xhr.dispatchEvent(new ProgressEvent("load"));
    xhr.dispatchEvent(new ProgressEvent("loadend"));
  }
}

function convertBody(text: string, responseType: XMLHttpRequestResponseType, contentType: string): unknown {
  if (responseType === "json") {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (responseType === "blob") return new Blob([text], { type: contentType });
  if (responseType === "arraybuffer") return new TextEncoder().encode(text).buffer;
  if (responseType === "document") return new DOMParser().parseFromString(text, contentType.includes("xml") ? "application/xml" : "text/html");
  return text;
}

function parseRawHeaders(raw: string): HeaderPair[] {
  return raw
    .trim()
    .split(/[\r\n]+/)
    .filter(Boolean)
    .map((line) => {
      const index = line.indexOf(":");
      return { name: line.slice(0, index).trim(), value: line.slice(index + 1).trim() };
    });
}

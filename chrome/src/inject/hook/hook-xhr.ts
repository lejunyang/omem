import { gateBody, type GatePermit, type HookGate } from "./hook-gate.ts";
import type { MockScriptOutput } from "../../shared/mock/mock-script.ts";
import type { BodyTap } from "./hook-bodies.ts";
import type { HookEngine } from "./hook-mock-engine.ts";
import { absoluteUrl, type Remember, type Candidates } from "./hook-request.ts";
import { sendHookRequest } from "./hook-send.ts";
import { readXhrResponse } from "./hook-xhr-response.ts";
import { uploadSize } from "../../shared/actuator/upload-summary.ts";

interface XhrMeta {
  method: string;
  url: string;
  async: boolean;
  headers: Record<string, string>;
  mocked: boolean;
  credentials: boolean;
  mimeOverride: boolean;
}

/**
 * 命中 Mock 或取得任务许可的异步 XHR 用原生 fetch 真正发请求（或直接给出变体），
 * 再在页面持有的那个 XHR 实例上覆盖 readyState / status / response 等只读属性并派发事件。
 * 任务许可走同一个禁止重定向的入口；本人手动且未命中 Mock 的请求保留原生实现。
 */
export function patchXhr(remember: Remember, candidatesFor: Candidates, tap: BodyTap, engine: HookEngine, mark: Remember, nativeFetch: typeof fetch, gate: HookGate): void {
  const Xhr = window.XMLHttpRequest;
  if (typeof Xhr !== "function") return;
  const metas = new WeakMap<XMLHttpRequest, XhrMeta>();
  const controllers = new WeakMap<XMLHttpRequest, AbortController>();
  const inners = new WeakMap<XMLHttpRequest, XMLHttpRequest>();
  const { open, send, setRequestHeader, abort } = Xhr.prototype;
  const uploadUsed = new WeakSet<XMLHttpRequest>();
  const upload = Object.getOwnPropertyDescriptor(Xhr.prototype, "upload")!;
  // 任务里的写由 fetch 代发，浏览器不会在原 XHR 的 upload 上报进度；记下用过 upload 的实例，代发时按顺序补发
  // loadstart → progress → load → loadend（进度只有开始和发完两点，lengthComputable 用估算的总字节数）。
  Object.defineProperty(Xhr.prototype, "upload", { ...upload, get(this: XMLHttpRequest) {
    uploadUsed.add(this); return upload.get!.call(this);
  } });
  const uploadEvents = (xhr: XMLHttpRequest, total: number) => {
    const target = upload.get!.call(xhr) as XMLHttpRequestUpload;
    const fire = (type: string, loaded: number) => target.dispatchEvent(new ProgressEvent(type, { lengthComputable: true, loaded, total }));
    return { start: () => fire("loadstart", 0), done: () => { fire("progress", total); fire("load", total); fire("loadend", total); },
      failed: () => { fire("error", 0); fire("loadend", 0); } };
  };
  const overrideMimeType = Xhr.prototype.overrideMimeType;
  Xhr.prototype.overrideMimeType = function (mime) {
    const meta = metas.get(this); if (meta) meta.mimeOverride = true;
    return overrideMimeType.call(this, mime);
  };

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
    metas.set(this, { method: String(method).toUpperCase(), url: absoluteUrl(url), async, headers: {}, mocked: false,
      credentials: arguments.length > 3, mimeOverride: false });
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
      if (!gate.initialized() && /^(POST|PUT|PATCH|DELETE)$/.test(meta.method)) throw new Error("页面尚未握手，同步 XHR 请求未发送");
      if (gate.needed(meta.method, meta.url) && !gate.network()) { gate.unsupported("sync-xhr"); finishError(this, "error"); throw new Error("助手任务内的同步 XHR 无法等待审批，请求未发送"); }
      tapRequest(); return send.call(this, body);
    }
    remember(meta.method, meta.url);
    const xhr = this;
    const controller = new AbortController();
    const started = performance.now();
    let timedOut = false;
    let permit: GatePermit | undefined;
    let scope: ReturnType<HookGate["scope"]> | undefined;
    const stopped = () => {
      if (metas.get(xhr) === meta) { release(new Error("XHR 请求已取消")); finishError(xhr, timedOut ? "timeout" : "abort"); }
    };
    function release(error?: unknown) {
      if (error !== undefined && !permit) gate.failure(error);
      permit?.release(error);
      controller.signal.removeEventListener("abort", stopped);
      if (controllers.get(xhr) === controller) controllers.delete(xhr);
    }
    controllers.set(xhr, controller);
    controller.signal.addEventListener("abort", stopped, { once: true });
    const authorize = async () => {
      await gate.ready(meta.method, controller.signal);
      scope = /^(POST|PUT|PATCH|DELETE)$/.test(meta.method) || gate.needed(meta.method, meta.url) ? gate.scope() : undefined;
      if (gate.needed(meta.method, meta.url)) permit = await gate.before({ method: meta.method, url: meta.url,
        ...await gateBody(body), contentType: Object.entries(meta.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] }, controller.signal);
      controller.signal.throwIfAborted(); tapRequest();
      return candidatesFor(meta.url);
    };
    void authorize().then(async () => {
      if (controller.signal.aborted) { release(); return; }
      scope?.assert();
      permit?.assert();
      if (permit && (meta.credentials || meta.mimeOverride || xhr.responseType === "document" || body instanceof Document)) {
        throw new Error("助手任务内的 XHR 不支持 open 凭据、文档响应/正文或 overrideMimeType，请求未发送");
      }
      const progress = permit && uploadUsed.has(xhr) ? uploadEvents(xhr, uploadSize(body)) : undefined;
      const request = { ...meta, body: typeof body === "string" ? body : "" };
      const entry = engine.active() && engine.match(request);
      // 无 Mock 的任务写请求也必须接管；原生 XHR 无法关闭 307/308 自动重定向。
      if (entry || permit) {
        const timer = xhr.timeout ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, Math.max(0, xhr.timeout - (performance.now() - started))) : undefined;
        try {
          xhr.dispatchEvent(new ProgressEvent("loadstart")); controller.signal.throwIfAborted();
          progress?.start();
          const real = async () => {
            try {
              const response = await sendHookRequest(nativeFetch, meta.url, {
                method: meta.method, headers: meta.headers, body: body as BodyInit | null,
                credentials: xhr.withCredentials ? "include" : "same-origin", signal: controller.signal,
              }, meta.method, permit, scope);
              // 拿到响应头说明请求体已经发完。
              progress?.done();
              return response;
            } catch (error) { progress?.failed(); throw error; }
          };
          const { response, mocked, patchMiss } = entry ? await engine.execute(entry, request, real, controller.signal)
            : { response: await real(), mocked: false, patchMiss: false };
          const { bytes, text } = await readXhrResponse(xhr, response, controller.signal);
          controller.signal.throwIfAborted();
          meta.mocked = mocked;
          if (mocked) mark(meta.method, meta.url);
          const result = { status: response.status, headers: Object.fromEntries(response.headers), body: text };
          release();
          if (entry) engine.report(entry, request, true, patchMiss);
          finish(xhr, response.statusText, response.url, result, bytes);
        } catch (error) {
          release(error);
          if (entry) engine.report(entry, request, false, !controller.signal.aborted && entry.variant.patch !== undefined);
          if (!controller.signal.aborted) finishError(xhr, "error");
        } finally { clearTimeout(timer); release(); }
        return;
      }
      scope?.assert();
      // 原生 XHR 的完成由 loadend 确认；发起 send 不能提前结束后台的请求跟踪。
      controller.signal.removeEventListener("abort", stopped); controllers.delete(xhr);
      xhr.addEventListener("loadend", () => release(xhr.status === 0 ? new Error("XHR 请求失败") : undefined), { once: true });
      send.call(xhr, body);
    }).catch(error => {
      release(error);
      if (!controller.signal.aborted) { finishError(xhr, "error"); xhr.dispatchEvent(new CustomEvent("omem:request-denied", { detail: String(error) })); }
    });
  };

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
    Object.defineProperty(xhr, "responseText", { configurable: true, get: () => {
      if (xhr.responseType !== "" && xhr.responseType !== "text") throw new DOMException("responseText 只适用于文本响应", "InvalidStateError");
      return result.body;
    } });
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

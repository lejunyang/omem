import { clipBody, findPartner, mergeRequests, redactHeaders, redactUrl, type RecordedRequest, type RecordingSession, webRequestType } from "../../shared/recording/recording.ts";
import { parseHookBody } from "../../shared/network/page-hook-protocol.ts";
import * as store from "../../shared/recording/recording-store.ts";

const RECENT_LIMIT = 400;
const INFLIGHT_LIMIT = 3000;
type BodyDetails = chrome.webRequest.WebRequestBodyDetails;

/** 三种观测来源共用一次合并；串行写入，避免同一请求的旧版本晚落库覆盖新正文。 */
export function createRecordingNetwork(
  getSession: () => RecordingSession | null,
  recording: (tabId: number) => boolean,
  whenReady: (run: () => void) => void,
  changed: () => void
) {
  const inflight = new Map<string, RecordedRequest>();
  const recent: RecordedRequest[] = [];
  let pending = Promise.resolve();
  // ---------- 请求 ----------

  // 接着录沿用同一个会话编号。各来源都按请求发起时间判断，防止停录期间的请求在恢复后才交到后台。
  function currentSession(tabId: number, at: number): RecordingSession | null {
    const session = getSession();
    return session && recording(tabId) && at >= (session.bodyStartedAt ?? session.startedAt) ? session : null;
  }

  function decodeBody(body: BodyDetails["requestBody"]): { requestBody?: string; requestBodyTruncated?: boolean } {
    if (!body || body.error) return {};
    let text = "";
    if (body.formData) {
      const params = new URLSearchParams();
      for (const [key, values] of Object.entries(body.formData)) for (const value of values) params.append(key, String(value));
      text = params.toString();
    } else if (body.raw?.length) {
      const bytes = body.raw.filter((part) => part.bytes).map((part) => new Uint8Array(part.bytes!));
      if (!bytes.length) return {};
      const merged = new Uint8Array(bytes.reduce((n, part) => n + part.length, 0));
      let offset = 0;
      for (const part of bytes) {
        merged.set(part, offset);
        offset += part.length;
      }
      text = new TextDecoder("utf-8", { fatal: false }).decode(merged.subarray(0, 512 * 1024));
    }
    const clipped = clipBody(text);
    return clipped.body ? { requestBody: clipped.body, requestBodyTruncated: clipped.truncated } : {};
  }

  /** 一条记录落定：先找另一边记的同一个请求合并，再写库。 */
  function keep(incoming: RecordedRequest): Promise<void> {
    const active = getSession();
    const next = pending.then(async () => {
      if (!active || getSession() !== active) return;
      const session = active;
      const partner = findPartner(recent, incoming, session.bodyStartedAt ?? session.startedAt);
      let record = incoming;
      if (partner) {
        record = mergeRequests(partner, incoming);
        recent[recent.indexOf(partner)] = record;
        if (record.responseBody !== undefined && partner.responseBody === undefined) session.bodies = (session.bodies ?? 0) + 1;
      } else {
        recent.push(record);
        if (recent.length > RECENT_LIMIT) recent.shift();
        session.requests = (session.requests ?? 0) + 1;
        if (record.responseBody !== undefined) session.bodies = (session.bodies ?? 0) + 1;
      }
      await store.putRequest(record, session);
      changed();
    });
    pending = next.catch(() => undefined);
    return next;
  }

  function finish(requestId: string, patch: Partial<RecordedRequest>): void {
    const entry = inflight.get(requestId);
    if (!entry) return;
    inflight.delete(requestId);
    if (!recording(entry.tabId)) return;
    void keep({ ...entry, ...patch }).catch(() => undefined);
  }

  const onBeforeRequest = (details: BodyDetails) =>
    whenReady(() => {
      if (!currentSession(details.tabId, details.timeStamp) || !/^(https?|wss?):/.test(details.url)) return;
      inflight.set(details.requestId, {
        id: `wr-${details.requestId}-${Math.round(details.timeStamp)}`,
        tabId: details.tabId,
        at: details.timeStamp,
        method: details.method,
        url: redactUrl(details.url),
        type: webRequestType(details.type),
        ...decodeBody(details.requestBody),
        source: "webRequest"
      });
      if (inflight.size > INFLIGHT_LIMIT) inflight.delete(inflight.keys().next().value!);
    });

  const onSendHeaders = (details: chrome.webRequest.WebRequestHeadersDetails) =>
    whenReady(() => {
      const entry = inflight.get(details.requestId);
      if (entry) entry.requestHeaders = redactHeaders(details.requestHeaders);
    });

  const responsePatch = (details: chrome.webRequest.WebResponseCacheDetails) => {
    const entry = inflight.get(details.requestId);
    const contentType = details.responseHeaders?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
    return { status: details.statusCode, durationMs: entry ? Math.round(details.timeStamp - entry.at) : null, mimeType: contentType.split(";")[0], responseHeaders: redactHeaders(details.responseHeaders) };
  };

  // 重定向的每一跳各算一个请求：同一个 requestId 接着会再走一次 onBeforeRequest。
  const onBeforeRedirect = (details: chrome.webRequest.WebRedirectionResponseDetails) => whenReady(() => finish(details.requestId, responsePatch(details)));
  const onCompleted = (details: chrome.webRequest.WebResponseCacheDetails) => whenReady(() => finish(details.requestId, responsePatch(details)));
  const onErrorOccurred = (details: chrome.webRequest.WebResponseErrorDetails) =>
    whenReady(() => {
      const entry = inflight.get(details.requestId);
      finish(details.requestId, { error: details.error, durationMs: entry ? Math.round(details.timeStamp - entry.at) : null });
    });

  /** DevTools 页面送来的记录（带响应体）：和 webRequest 记的同一个请求合并，没有对应的就单独记。 */
  async function takeHar(tabId: number, entries: RecordedRequest[]): Promise<void> {
    for (const entry of entries) {
      if (currentSession(tabId, entry.at)) await keep({ ...entry, tabId, source: "devtools" });
    }
  }

  /** 不信页面给的 tabId 或来源；正文消息只是一份材料，不触发请求、脚本或设置变化。 */
  async function takeHook(tabId: number, json: unknown): Promise<boolean> {
    if (!recording(tabId)) return false;
    const body = parseHookBody(json);
    if (!body || body.sessionId !== currentSession(tabId, body.at)?.id || body.at > Date.now() + 3000) return false;
    const clipped = clipBody(body.body);
    await keep({ id: `hook-${crypto.randomUUID()}`, tabId, at: body.at, method: body.method, url: redactUrl(body.url), type: body.type,
      status: body.status, mimeType: body.mimeType, responseBody: body.mocked && body.body === "" ? "" : clipped.body, responseBodyTruncated: clipped.truncated || body.truncated,
      responseMocked: body.mocked, source: "hook" });
    return true;
  }

  function install(): void {
    const filter = { urls: ["<all_urls>"] };
    chrome.webRequest?.onBeforeRequest.addListener(onBeforeRequest, filter, ["requestBody"]);
    chrome.webRequest?.onSendHeaders.addListener(onSendHeaders, filter, ["requestHeaders"]);
    chrome.webRequest?.onBeforeRedirect.addListener(onBeforeRedirect, filter, ["responseHeaders"]);
    chrome.webRequest?.onCompleted.addListener(onCompleted, filter, ["responseHeaders"]);
    chrome.webRequest?.onErrorOccurred.addListener(onErrorOccurred, filter);
  }

  return { install, takeHar, takeHook, flush: () => pending,
    clear: () => { inflight.clear(); recent.length = 0; },
    stop: () => inflight.clear(),
    restore: async () => { recent.push(...await store.recentRequests(RECENT_LIMIT)); }
  };
}

import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import { redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";
import { isBrowserIconRequest, redactDiagnosticText } from "../../shared/diagnostics/diagnostic-data.ts";
import type { DiagnosticRequest } from "../../shared/diagnostics/diagnostic-messages.ts";
import { normalizeStoredList } from "../../shared/stored-list.ts";
import { attachBody, boundRequests, matchBody, type Observation, safeHeaders, safeUpload } from "./diagnostic-network.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";
import { readingSnippet } from "./diagnostic-snippets.ts";

/** page：这个标签页现在的页面地址（遮盖后）；同源换页（含单页应用改地址）时更新，记到之后的每条请求上。 */
interface TabRequests { origin: string; page?: string; requests: DiagnosticRequest[] }
const key = (tabId: number) => "omem.diagnostic.requests." + tabId;
const site = (url: string) => URL.canParse(url) ? new URL(url).origin : "";

export function createDiagnosticRequests(changed: (tabId: number) => void) {
  const tabs = new Map<number, TabRequests>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const inflight = new Map<string, { tabId: number; at: number; stale?: boolean; api?: Observation }>();
  const observations = new Map<string, Observation>();
  const queue = createTabOperationQueue();

  /** 同一标签页的读回、事件、延迟写和删除都串行；不同标签页各读自己的键。 */
  async function load(tabId: number): Promise<TabRequests> {
    let state = tabs.get(tabId);
    if (!state) {
      const stored = (await getStorageItems(chrome.storage.session, key(tabId)))[key(tabId)] as TabRequests | undefined;
      state = { origin: stored?.origin ?? "", page: stored?.page, requests: normalizeStoredList(stored?.requests) as DiagnosticRequest[] };
      boundRequests(state.requests);
      tabs.set(tabId, state);
    }
    return state;
  }

  function cancelSave(tabId: number) {
    clearTimeout(timers.get(tabId));
    timers.delete(tabId);
  }

  function saveSoon(tabId: number) {
    if (timers.has(tabId)) return;
    timers.set(tabId, setTimeout(() => {
      timers.delete(tabId);
      void queue(tabId, async () => {
        const state = tabs.get(tabId);
        if (!state?.requests.length) return;
        try {
          await setStorageItems(chrome.storage.session, { [key(tabId)]: state });
        } catch {
          // session 与其他功能共用配额。空间不足时先保住摘要，不让旧快照在 worker 重启后复活。
          await chrome.storage.session.remove(key(tabId));
          const requests = state.requests.map(({ requestHeaders, responseHeaders, requestBody, responseBody, ...row }) =>
            ({ ...row, detailsOmitted: true }));
          await setStorageItems(chrome.storage.session, { [key(tabId)]: { ...state, requests } });
        }
      }).catch(() => undefined);
    }, 1000));
  }

  async function navigate(tabId: number, origin: string) {
    const state = await load(tabId);
    if (state.origin !== origin && state.requests.length) {
      cancelSave(tabId);
      state.requests = [];
      await chrome.storage.session.remove(key(tabId));
      changed(tabId);
    }
    state.origin = origin;
    return state;
  }

  function trackNavigation(tabId: number, url: string) {
    const origin = site(url);
    // 先保存旧请求的引用；结束事件可能在异步读回旧站点之前就到达。
    const previous = [...inflight.values()].filter(start => start.tabId === tabId);
    const previousBodies = [...observations].filter(([, entry]) => entry.tabId === tabId);
    void queue(tabId, async () => {
      const current = await load(tabId);
      if (current.origin && current.origin !== origin) {
        for (const start of previous) {
          start.stale = true;
          if (start.api) start.api.stale = true;
        }
        for (const [id, entry] of previousBodies) {
          if (observations.get(id) === entry) observations.delete(id);
        }
      }
      const state = await navigate(tabId, origin);
      if (/^https?:/i.test(url)) state.page = redactUrl(url).slice(0, 2000);
    }).catch(() => undefined);
  }

  type Finished = chrome.webRequest.WebResponseErrorDetails | chrome.webRequest.WebResponseCacheDetails;
  function finish(details: Finished) {
    const start = inflight.get(details.requestId);
    inflight.delete(details.requestId);
    if (details.tabId < 0) return;
    const failed = "error" in details || details.statusCode >= 400;
    const api = details.type === "xmlhttprequest" && details.method !== "OPTIONS";
    // Chrome 把 fetch 和 XHR 都报作 xmlhttprequest。静态资源、预检等仍只看失败。
    if (!failed && !api) return;
    if (isBrowserIconRequest(details.url, details.type)) return;
    const { tabId } = details;
    void queue(tabId, async () => {
      if (start?.stale) return;
      const state = await load(tabId);
      // 刚装好或从休眠中醒来时可能只收到结束事件，这时仍记摘要，不猜耗时。
      if (!state.origin || !state.page) {
        const url = (await chrome.tabs.get(tabId)).url ?? "";
        if (!state.origin) state.origin = site(url);
        if (!state.page && /^https?:/i.test(url)) state.page = redactUrl(url).slice(0, 2000);
      }
      // 主文档自己失败时，它就是“这一页”
      const page = details.type === "main_frame" ? redactUrl(details.url).slice(0, 2000) : state.page;
      const request: DiagnosticRequest = {
        id: details.requestId + ":" + details.timeStamp,
        at: Math.floor(details.timeStamp), method: details.method.slice(0, 32), type: details.type,
        url: redactUrl(details.url).slice(0, 2000),
        ...("error" in details ? { error: redactDiagnosticText(details.error).slice(0, 256) } : { status: details.statusCode }),
        ...(start ? { durationMs: Math.max(0, Math.round(details.timeStamp - start.at)) } : {}),
        ...(page ? { page } : {})
      };
      if (api) {
        const responseHeaders = safeHeaders(details.responseHeaders);
        if (responseHeaders) request.responseHeaders = responseHeaders;
        if (start?.api) {
          Object.assign(request, start.api.details);
          start.api.details = {};
          start.api.row = request;
          attachBody(start.api);
        }
      }
      state.requests.push(request);
      boundRequests(state.requests);
      saveSoon(tabId);
      changed(tabId);
    }).catch(() => undefined);
  }

  function takeBody(sender: chrome.runtime.MessageSender, json: unknown) {
    const match = matchBody(observations.values(), sender, json);
    if (!match?.row) return;
    const tabId = match.tabId;
    void queue(tabId, async () => {
      const state = tabs.get(tabId);
      if (!state || !match.row || !state.requests.includes(match.row)) return;
      attachBody(match);
      boundRequests(state.requests);
      saveSoon(tabId);
      changed(tabId);
    }).catch(() => undefined);
  }

  function install() {
    const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
    chrome.webRequest.onBeforeRequest.addListener((d) => {
      if (d.tabId < 0) return;
      if (d.type === "main_frame") trackNavigation(d.tabId, d.url);
      let api: Observation | undefined;
      if (d.type === "xmlhttprequest" && d.method !== "OPTIONS") {
        // 当前 @types/chrome 的 webRequest 缺 documentId。拿不到时不把页面事件配给网络请求。
        const { documentId } = d as { documentId?: string };
        if (readingSnippet(d.tabId, documentId, d.url)) {
          inflight.set(d.requestId, { tabId: d.tabId, at: d.timeStamp, stale: true });
          return;
        }
        api = { tabId: d.tabId, at: d.timeStamp, method: d.method, url: redactUrl(d.url).split("#")[0],
          frameId: d.frameId, documentId, details: safeUpload(d.requestBody) };
        observations.set(d.requestId, api);
        if (observations.size > 400) observations.delete(observations.keys().next().value!);
      }
      inflight.set(d.requestId, { tabId: d.tabId, at: d.timeStamp, api });
      if (inflight.size > 3000) inflight.delete(inflight.keys().next().value!);
    }, filter, ["requestBody"]);
    chrome.webRequest.onSendHeaders.addListener(d => {
      const api = inflight.get(d.requestId)?.api;
      const headers = api && safeHeaders(d.requestHeaders);
      if (api && headers) api.details.requestHeaders = headers;
    }, filter, ["requestHeaders"]);
    chrome.webRequest.onBeforeRedirect.addListener(finish, filter, ["responseHeaders"]);
    chrome.webRequest.onCompleted.addListener(finish, filter, ["responseHeaders"]);
    chrome.webRequest.onErrorOccurred.addListener(finish, filter);
    // 未授权的新站点收不到 webRequest，tabs 仍能通知主文档已换站。
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url) trackNavigation(tabId, change.url);
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      for (const [id, entry] of inflight) if (entry.tabId === tabId) inflight.delete(id);
      for (const [id, entry] of observations) if (entry.tabId === tabId) observations.delete(id);
      void queue(tabId, async () => {
        cancelSave(tabId);
        tabs.delete(tabId);
        await chrome.storage.session.remove(key(tabId));
      }).catch(() => undefined);
    });
  }

  return { install, takeBody, read: (tabId: number, url: string) => queue(tabId, async () =>
    (await navigate(tabId, site(url))).requests.map(row => ({ ...row }))) };
}

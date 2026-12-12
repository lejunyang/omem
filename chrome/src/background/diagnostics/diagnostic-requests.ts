import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import { redactUrl } from "../../shared/recording/recording.ts";
import { isBrowserIconRequest, redactDiagnosticText } from "../../shared/diagnostics/diagnostic-data.ts";
import type { FailedRequest } from "../../shared/diagnostics/diagnostic-messages.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";

/** page：这个标签页现在的页面地址（遮盖后）；同源换页（含单页应用改地址）时更新，记到之后的每条请求上。 */
interface TabFailures { origin: string; page?: string; requests: FailedRequest[] }
const key = (tabId: number) => "omem.diagnostic.requests." + tabId;
const site = (url: string) => URL.canParse(url) ? new URL(url).origin : "";

export function createDiagnosticRequests(changed: (tabId: number) => void) {
  const tabs = new Map<number, TabFailures>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const inflight = new Map<string, { tabId: number; at: number; stale?: boolean }>();
  const queue = createTabOperationQueue();

  /** 同一标签页的读回、事件、延迟写和删除都串行；不同标签页各读自己的键。 */
  async function load(tabId: number): Promise<TabFailures> {
    let state = tabs.get(tabId);
    if (!state) {
      const stored = (await getStorageItems(chrome.storage.session, key(tabId)))[key(tabId)] as TabFailures | undefined;
      state = stored ?? { origin: "", requests: [] };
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
        if (state?.requests.length) await setStorageItems(chrome.storage.session, { [key(tabId)]: state });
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
    void queue(tabId, async () => {
      const current = await load(tabId);
      if (current.origin && current.origin !== origin) {
        for (const start of previous) start.stale = true;
      }
      const state = await navigate(tabId, origin);
      if (/^https?:/i.test(url)) state.page = redactUrl(url).slice(0, 2000);
    }).catch(() => undefined);
  }

  type Finished = chrome.webRequest.WebResponseErrorDetails | chrome.webRequest.WebResponseCacheDetails;
  function finish(details: Finished) {
    const start = inflight.get(details.requestId);
    inflight.delete(details.requestId);
    if (details.tabId < 0 || (!("error" in details) && details.statusCode < 400)) return;
    if (isBrowserIconRequest(details.url, details.type)) return;
    const { tabId } = details;
    void queue(tabId, async () => {
      if (start?.stale) return;
      const state = await load(tabId);
      // 扩展可能刚装好，或从休眠中只收到请求结束事件，仍记失败，耗时可缺省。
      if (!state.origin || !state.page) {
        const url = (await chrome.tabs.get(tabId)).url ?? "";
        if (!state.origin) state.origin = site(url);
        if (!state.page && /^https?:/i.test(url)) state.page = redactUrl(url).slice(0, 2000);
      }
      // 主文档自己失败时，它就是“这一页”
      const page = details.type === "main_frame" ? redactUrl(details.url).slice(0, 2000) : state.page;
      const request: FailedRequest = {
        at: Math.floor(details.timeStamp), method: details.method.slice(0, 32), type: details.type,
        url: redactUrl(details.url).slice(0, 2000),
        ...("error" in details ? { error: redactDiagnosticText(details.error).slice(0, 256) } : { status: details.statusCode }),
        ...(start ? { durationMs: Math.max(0, Math.round(details.timeStamp - start.at)) } : {}),
        ...(page ? { page } : {})
      };
      state.requests.push(request);
      if (state.requests.length > 30) state.requests.shift();
      saveSoon(tabId);
      changed(tabId);
    }).catch(() => undefined);
  }

  function install() {
    const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
    chrome.webRequest.onBeforeRequest.addListener((d) => {
      if (d.tabId < 0) return;
      if (d.type === "main_frame") trackNavigation(d.tabId, d.url);
      inflight.set(d.requestId, { tabId: d.tabId, at: d.timeStamp });
      if (inflight.size > 3000) inflight.delete(inflight.keys().next().value!);
    }, filter);
    chrome.webRequest.onCompleted.addListener(finish, filter);
    chrome.webRequest.onErrorOccurred.addListener(finish, filter);
    // 未授权的新站点收不到 webRequest，tabs 仍能通知主文档已换站。
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url) trackNavigation(tabId, change.url);
    });
    chrome.tabs.onRemoved.addListener((tabId) => {
      for (const [id, entry] of inflight) if (entry.tabId === tabId) inflight.delete(id);
      void queue(tabId, async () => {
        cancelSave(tabId);
        tabs.delete(tabId);
        await chrome.storage.session.remove(key(tabId));
      }).catch(() => undefined);
    });
  }

  return { install, read: (tabId: number, url: string) => queue(tabId, async () => [...(await navigate(tabId, site(url))).requests]) };
}

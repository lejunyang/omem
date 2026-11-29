import { CONNECTIONS_STORAGE_KEY, normalizeConnections } from "../shared/connections";
import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "../shared/extension-storage";
import { requestFor } from "../shared/omem-client";
import {
  cachedPageContext,
  displayPageUrl,
  normalizePageContext,
  normalizePageContextCache,
  PAGE_CONTEXT_CACHE_KEY,
  PAGE_CONTEXT_DWELL_MS,
  PAGE_CONTEXT_PORT,
  PAGE_CONTEXT_TEXT_MAX,
  pageContextCacheKey,
  pageContextSkip,
  pageContextUrl,
  type PageContextResult,
  type PageContextState,
  type PageContextStateMessage,
  type PageContextWatchMessage,
  storePageContext
} from "../shared/page-context";

// 侧边栏顶部「这一页」的查询（设计在仓库 docs/v2/browser-extension.md 第六节）：
// - 只在侧边栏开着时查：侧边栏打开时经 PAGE_CONTEXT_PORT 连过来，带上窗口和连接；连接断了就是关了。
// - 切到一个网页并停留 3 秒后查一次；快速翻过的标签页不查（计时器被下一次切换取消）。
// - 同一个规范化地址 15 分钟内只查一次，结果存 chrome.storage.session（最多 200 个，浏览器关掉就清）。
// - 非 http(s)、无痕窗口、没连上 omem 不查；这时侧边栏只显示地址。
// - 页面的第一个 h1 用 scripting 读，只有已经有这个站点的权限时才读，不为它弹授权；没权限就只带地址和标题。
// 查询经 omem 的 POST /api/browser/context，全程不调模型；失败了侧边栏安静地只显示地址，不缓存失败。

export interface TabInfo {
  id: number;
  windowId: number;
  url: string;
  title: string;
  favIconUrl?: string;
  incognito: boolean;
}

/** 和外界打交道的几件事，测试里换成假的。 */
export interface ContextServiceDeps {
  activeTab(windowId: number): Promise<TabInfo | null>;
  heading(tab: TabInfo): Promise<string>;
  fetchContext(connectionId: string, body: { url: string; title?: string; heading?: string }): Promise<unknown>;
  cache: StorageAreaLike;
  /** 读 chrome.runtime.lastError 用 */
  runtime: RuntimeLike;
  now(): number;
  /** 侧边栏自己的页面地址：侧边栏被当成普通标签页打开（开发、测试）时，切到它不算换了一页 */
  ownPageUrl: string;
}

interface Watcher {
  post(message: PageContextStateMessage): void;
  connected: boolean;
  connectionId: string;
}

export function createContextService(deps: ContextServiceDeps = chromeDeps()) {
  const watchers = new Map<number, Watcher>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  /** 每个窗口排过的序号：只采用最新一次切换的结果（慢的旧查询回来时不覆盖新的） */
  const turns = new Map<number, number>();
  const inflight = new Map<string, Promise<PageContextResult>>();
  /** 每个窗口最近一次发出去的状态：侧边栏自己被当成标签页打开、重新加载时补发给它 */
  const lastState = new Map<number, PageContextState | null>();

  function post(windowId: number, state: PageContextState | null): void {
    lastState.set(windowId, state);
    watchers.get(windowId)?.post({ type: "omem-here:state", state });
  }

  async function readCache(): Promise<ReturnType<typeof normalizePageContextCache>> {
    const items = await getStorageItems(deps.cache, [PAGE_CONTEXT_CACHE_KEY], deps.runtime).catch(() => ({}) as Record<string, unknown>);
    return normalizePageContextCache(items[PAGE_CONTEXT_CACHE_KEY]);
  }

  /** 查一次 omem 并记进缓存；同一个键正在查时共用那一次。 */
  function lookup(key: string, connectionId: string, tab: TabInfo, url: string): Promise<PageContextResult> {
    const running = inflight.get(key);
    if (running) return running;
    const task = (async () => {
      const heading = (await deps.heading(tab).catch(() => "")).trim().slice(0, PAGE_CONTEXT_TEXT_MAX);
      const title = tab.title.trim().slice(0, PAGE_CONTEXT_TEXT_MAX);
      const result = normalizePageContext(await deps.fetchContext(connectionId, { url, ...(title ? { title } : {}), ...(heading ? { heading } : {}) }));
      // 读最新的缓存再写：几个窗口同时查时不互相覆盖掉
      const entries = storePageContext(await readCache(), key, result, deps.now());
      await setStorageItems(deps.cache, { [PAGE_CONTEXT_CACHE_KEY]: entries }, deps.runtime).catch(() => undefined);
      return result;
    })().finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  }

  /** 这个窗口的当前标签页变了（切换、导航、侧边栏刚打开、连接变了）：先显示地址，停留够了再查。 */
  async function refresh(windowId: number): Promise<void> {
    const watcher = watchers.get(windowId);
    if (!watcher) return;
    const tab = await deps.activeTab(windowId).catch(() => null);
    if (watchers.get(windowId) !== watcher) return;
    // 侧边栏自己被当成普通标签页打开（开发、截图、测试）：切到它不算换了一页，接着显示前一个网页的，
    // 也不打断那一页正在等的 3 秒
    if (tab?.url.startsWith(deps.ownPageUrl)) {
      const last = lastState.get(windowId);
      if (last !== undefined) watcher.post({ type: "omem-here:state", state: last });
      return;
    }
    clearTimeout(timers.get(windowId));
    const turn = (turns.get(windowId) ?? 0) + 1;
    turns.set(windowId, turn);
    const current = () => turns.get(windowId) === turn && watchers.get(windowId) === watcher;
    if (!tab) return post(windowId, null);
    const base: PageContextState = { tabId: tab.id, url: displayPageUrl(tab.url), title: tab.title, ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}), status: "skipped" };
    const skip = pageContextSkip({ url: tab.url, incognito: tab.incognito, sidepanelOpen: true, connected: watcher.connected });
    if (skip) return post(windowId, { ...base, skip });

    const url = pageContextUrl(tab.url)!;
    const key = pageContextCacheKey(watcher.connectionId, url);
    const cached = cachedPageContext(await readCache(), key, deps.now());
    if (!current()) return;
    if (cached) return post(windowId, { ...base, status: "ready", result: cached });

    post(windowId, { ...base, status: "waiting" });
    timers.set(
      windowId,
      setTimeout(async () => {
        timers.delete(windowId);
        // 停留期间换了页（地址变了）就不查这一页，等那次切换自己的计时
        const still = await deps.activeTab(windowId).catch(() => null);
        if (!current() || still?.id !== tab.id || pageContextUrl(still.url) !== url) return;
        post(windowId, { ...base, title: still.title, status: "loading" });
        try {
          const result = await lookup(key, watcher.connectionId, still, url);
          if (current()) post(windowId, { ...base, title: still.title, status: "ready", result });
        } catch {
          if (current()) post(windowId, { ...base, title: still.title, status: "error" });
        }
      }, PAGE_CONTEXT_DWELL_MS)
    );
  }

  /** 侧边栏连过来：记下它的窗口，断开时忘掉（之后这个窗口不再查）。 */
  function connect(port: { postMessage(message: unknown): void; onMessage: { addListener(fn: (message: unknown) => void): void }; onDisconnect: { addListener(fn: () => void): void } }): void {
    let windowId: number | null = null;
    port.onMessage.addListener((raw) => {
      const message = raw as Partial<PageContextWatchMessage> | null;
      if (message?.type !== "omem-here:watch" || typeof message.windowId !== "number") return;
      const previous = windowId !== null ? watchers.get(windowId) : undefined;
      windowId = message.windowId;
      const watcher: Watcher = { post: (m) => port.postMessage(m), connected: !!message.connected, connectionId: String(message.connectionId ?? "") };
      watchers.set(windowId, watcher);
      if (!previous || previous.connected !== watcher.connected || previous.connectionId !== watcher.connectionId) void refresh(windowId);
    });
    port.onDisconnect.addListener(() => {
      if (windowId === null) return;
      clearTimeout(timers.get(windowId));
      timers.delete(windowId);
      watchers.delete(windowId);
      turns.set(windowId, (turns.get(windowId) ?? 0) + 1);
    });
  }

  /** 在 service worker 启动时同步注册监听（MV3：晚注册会漏掉唤醒它的那个事件）。 */
  function install(): void {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name === PAGE_CONTEXT_PORT) connect(port);
    });
    chrome.tabs.onActivated.addListener(({ windowId }) => void refresh(windowId));
    chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
      // 地址变了、加载完、标题变了（单页应用常常只改标题）都重新看一次；同一地址有缓存时不会重查
      if (tab.active && (change.url || change.status === "complete" || change.title)) void refresh(tab.windowId);
    });
    chrome.windows.onRemoved.addListener((windowId) => watchers.delete(windowId));
  }

  return { install, connect, refresh };
}

function chromeDeps(): ContextServiceDeps {
  return {
    async activeTab(windowId) {
      const [tab] = await chrome.tabs.query({ active: true, windowId });
      if (typeof tab?.id !== "number") return null;
      return { id: tab.id, windowId, url: tab.url ?? tab.pendingUrl ?? "", title: tab.title ?? "", favIconUrl: tab.favIconUrl, incognito: tab.incognito };
    },
    async heading(tab) {
      // 没有这个站点的权限就不读（scripting 会报错），也不为它弹授权
      const origin = new URL(tab.url);
      if (!(await chrome.permissions.contains({ origins: [`${origin.protocol}//${origin.host}/*`] }))) return "";
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => (document.querySelector("h1")?.textContent ?? "").replace(/\s+/g, " ").trim()
      });
      return typeof injection?.result === "string" ? injection.result : "";
    },
    async fetchContext(connectionId, body) {
      const items = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY]);
      const all = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
      const connection = all.find((item) => item.id === connectionId);
      if (!connection) throw new Error("连接已经不在了");
      return requestFor(connection, all)("/api/browser/context", { body, timeoutMs: 10_000 });
    },
    cache: chrome.storage.session,
    runtime: chrome.runtime,
    now: () => Date.now(),
    ownPageUrl: chrome.runtime.getURL("sidepanel.html")
  };
}

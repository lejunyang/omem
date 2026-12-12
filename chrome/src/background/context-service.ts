import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, normalizeConnections } from "../shared/connections";
import { DEFAULT_HERE_SETTINGS, HERE_SETTINGS_STORAGE_KEY, type HereSettings, loadHereSettings, normalizeHereSettings, sitePatternOf } from "../shared/here/here-settings";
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
  pageContextBadgeText,
  pageContextCacheKey,
  pageContextSkip,
  pageContextUrl,
  type PageContextResult,
  type PageContextState,
  type PageContextStateMessage,
  type PageContextWatchMessage,
  storePageContext
} from "../shared/here/page-context";

// 侧边栏顶部「这一页」的查询（设计在仓库 docs/v2/adapters/browser-extension.md 第六节）：
// - 只在侧边栏开着时查：侧边栏打开时经 PAGE_CONTEXT_PORT 连过来，带上窗口和连接；连接断了就是关了。
// - 切到一个网页并停留 3 秒后查一次；快速翻过的标签页不查（计时器被下一次切换取消）。
// - 同一个规范化地址 15 分钟内只查一次，结果存 chrome.storage.session（最多 200 个，浏览器关掉就清）。
// - 非 http(s)、无痕窗口、没连上 omem、本人排除的站点、搜索结果页不查；这时侧边栏只显示地址。
// - 本人没同意过的站点也不查（shared/here/here-settings.ts 的 allowed / allowAll）：状态带上 skip "consent" 和站点，侧边栏在原位问；
//   本人在询问上点了同意，设置一变（storage.onChanged）这个窗口不等 3 秒立刻查。“侧边栏关着也查”同样只查同意过的站点。
// - 管理页打开“侧边栏关着也查”（shared/here/here-settings.ts）后，没开侧边栏的窗口也照样查，用当前选中的连接；
//   开着这一项时，有内容就在工具栏图标上按标签页标个数（chrome.action.setBadgeText 带 tabId），没内容清掉。
//   录制优先：录制中工具栏上是不带 tabId 的全局角标“REC”，带 tabId 的数会盖住它，所以录制中不标数、已标的清掉，
//   录完再按各窗口最近一次的结果标回来。录不录看全局角标有没有字（deps.globalBadgeBusy），不读录制服务的内部状态。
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
  /** 侧边栏关着时用哪条连接查：当前选中的那条；没有、或没登录（没令牌）返回 null */
  backgroundConnection(): Promise<{ connectionId: string } | null>;
  /** 工具栏图标上这个标签页的数；空字符串清掉 */
  setBadge(tabId: number, text: string): void;
  /** 全局角标正被别的功能占着（录制中的 REC）：这时不标数 */
  globalBadgeBusy(): Promise<boolean>;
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
  /** 每个窗口最近一次看的网页（不算侧边栏自己）：侧边栏被当成标签页打开、又在它上面改了设置时，拿它重新判断 */
  const lastTabs = new Map<number, TabInfo>();
  let settings: HereSettings = DEFAULT_HERE_SETTINGS;
  /** 标过数的标签页：关掉“侧边栏关着也查”时逐个清掉 */
  const badged = new Set<number>();

  /** 发给侧边栏（开着时），并在开了“侧边栏关着也查”时更新工具栏图标上的数。 */
  function post(windowId: number, state: PageContextState | null): void {
    lastState.set(windowId, state);
    watchers.get(windowId)?.post({ type: "omem-here:state", state });
    if (state) void updateBadge(state);
  }

  /** 按一次结果标数或清掉；等待、查询中不动（免得数字闪一下）；录制中不标。 */
  async function updateBadge(state: PageContextState): Promise<void> {
    if (!settings.background || state.status === "waiting" || state.status === "loading") return;
    let text = state.status === "ready" ? pageContextBadgeText(state.result) : "";
    if (text && (await deps.globalBadgeBusy().catch(() => false))) text = "";
    if (!settings.background) return;
    if (!text && !badged.has(state.tabId)) return;
    deps.setBadge(state.tabId, text);
    if (text) badged.add(state.tabId);
    else badged.delete(state.tabId);
  }

  /** 录制开始、停止以后：录制中清掉所有数；录完按各窗口最近一次的结果标回来。 */
  async function recheckBadges(): Promise<void> {
    if (!settings.background) return;
    if (await deps.globalBadgeBusy().catch(() => false)) return clearBadges();
    for (const state of lastState.values()) if (state) await updateBadge(state);
  }

  function clearBadges(): void {
    for (const tabId of badged) deps.setBadge(tabId, "");
    badged.clear();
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

  /**
   * 这个窗口的当前标签页变了（切换、导航、侧边栏刚打开、连接变了、设置变了）：先显示地址，停留够了再查。
   * 侧边栏开着时用它报来的连接；关着时只有开了“侧边栏关着也查”才查，用当前选中的连接。
   * settingsChanged：设置变了的那次重看；immediate：不等 3 秒（本人刚在询问上点了同意）。
   */
  async function refresh(windowId: number, { immediate = false, settingsChanged = false }: { immediate?: boolean; settingsChanged?: boolean } = {}): Promise<void> {
    const watcher = watchers.get(windowId);
    if (!watcher && !settings.background) return;
    const [active, background] = await Promise.all([
      deps.activeTab(windowId).catch(() => null),
      watcher ? Promise.resolve(null) : deps.backgroundConnection().catch(() => null)
    ]);
    if (watchers.get(windowId) !== watcher) return;
    if (!watcher && !settings.background) return;
    // 侧边栏自己被当成普通标签页打开（开发、截图、测试）：切到它不算换了一页，接着显示前一个网页的，
    // 也不打断那一页正在等的 3 秒。只有设置变了（例如在询问上点了同意，这时前面的标签页正是侧边栏自己）
    // 才拿前一个网页重新判断一次，否则点了同意不会生效。
    const ownPage = !!active?.url.startsWith(deps.ownPageUrl);
    if (ownPage && !(settingsChanged && lastTabs.has(windowId))) {
      const last = lastState.get(windowId);
      if (last !== undefined) watcher?.post({ type: "omem-here:state", state: last });
      return;
    }
    const pageTab = ownPage ? lastTabs.get(windowId)! : active;
    if (pageTab) lastTabs.set(windowId, pageTab);
    clearTimeout(timers.get(windowId));
    const turn = (turns.get(windowId) ?? 0) + 1;
    turns.set(windowId, turn);
    const current = () => turns.get(windowId) === turn && watchers.get(windowId) === watcher;
    if (!pageTab) return post(windowId, null);
    const tab = pageTab;
    const connectionId = watcher ? watcher.connectionId : background?.connectionId ?? "";
    const connected = watcher ? watcher.connected : !!background;
    const base: PageContextState = { tabId: tab.id, url: displayPageUrl(tab.url), title: tab.title, ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}), status: "skipped" };
    const skip = pageContextSkip({ url: tab.url, incognito: tab.incognito, sidepanelOpen: !!watcher, connected, settings });
    if (skip === "consent") {
      // 没同意过的站点：不查，把要问的站点带给侧边栏，由它在「这一页」的位置问本人；问不出站点（不该发生）就当普通的不查
      const site = sitePatternOf(tab.url);
      return post(windowId, { ...base, skip, ...(site ? { site } : {}) });
    }
    if (skip) return post(windowId, { ...base, skip });

    const url = pageContextUrl(tab.url)!;
    const key = pageContextCacheKey(connectionId, url);
    const cached = cachedPageContext(await readCache(), key, deps.now());
    if (!current()) return;
    if (cached) return post(windowId, { ...base, status: "ready", result: cached });

    post(windowId, { ...base, status: "waiting" });
    timers.set(
      windowId,
      setTimeout(async () => {
        timers.delete(windowId);
        // 停留期间换了页（地址变了）就不查这一页，等那次切换自己的计时；前面是侧边栏自己时按前一个网页算
        const seen = await deps.activeTab(windowId).catch(() => null);
        const still = seen?.url.startsWith(deps.ownPageUrl) ? lastTabs.get(windowId) ?? null : seen;
        if (!current() || still?.id !== tab.id || pageContextUrl(still.url) !== url) return;
        post(windowId, { ...base, title: still.title, status: "loading" });
        try {
          const result = await lookup(key, connectionId, still, url);
          if (current()) post(windowId, { ...base, title: still.title, status: "ready", result });
        } catch {
          if (current()) post(windowId, { ...base, title: still.title, status: "error" });
        }
      }, immediate ? 0 : PAGE_CONTEXT_DWELL_MS)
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
      // 开着“侧边栏关着也查”时，侧边栏关掉以后这个窗口改用当前选中的连接接着查（角标照旧）
      if (settings.background) void refresh(windowId);
    });
  }

  /**
   * 设置变了（管理页、侧边栏的询问）：关掉“侧边栏关着也查”时清掉所有角标；排除的站点、搜索页的开关、同意的站点变了，各窗口重看一次当前页。
   * 没开侧边栏也没开后台查询的窗口 refresh 会直接返回，所以对所有窗口调一遍也不会多查。
   * 正在问本人（上一次是 consent）的窗口不再等 3 秒：本人刚点了同意，这一页他已经停在这儿了，立刻查。
   */
  async function setSettings(next: HereSettings, windowIds: readonly number[]): Promise<void> {
    const wasBackground = settings.background;
    settings = next;
    if (wasBackground && !next.background) clearBadges();
    await Promise.all(windowIds.map((id) => refresh(id, { immediate: lastState.get(id)?.skip === "consent", settingsChanged: true })));
  }

  /** 在 service worker 启动时同步注册监听（MV3：晚注册会漏掉唤醒它的那个事件）。 */
  function install(): void {
    // 设置在启动时异步读一次；读到之前按默认（侧边栏关着不查），读到后各窗口重看一次
    const windows = async () => (await chrome.windows.getAll().catch(() => [] as chrome.windows.Window[])).map((w) => w.id).filter((id): id is number => typeof id === "number");
    void loadHereSettings(chrome.storage.local)
      .catch(() => DEFAULT_HERE_SETTINGS)
      .then(async (loaded) => setSettings(loaded, await windows()));
    // 录制的开始、接着录、停止、放弃都是发给后台的 omem-record: 消息：等录制服务改完全局角标再看一次
    chrome.runtime.onMessage.addListener((message: unknown) => {
      const type = (message as { type?: unknown } | null)?.type;
      if (typeof type === "string" && /^omem-record:(start|resume|stop|discard|upload)/.test(type)) setTimeout(() => void recheckBadges(), 600);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (HERE_SETTINGS_STORAGE_KEY in changes) void windows().then((ids) => setSettings(normalizeHereSettings(changes[HERE_SETTINGS_STORAGE_KEY].newValue), ids));
      // 侧边栏关着时用的是当前选中的连接：换了连接各窗口重看
      else if (settings.background && (ACTIVE_CONNECTION_STORAGE_KEY in changes || CONNECTIONS_STORAGE_KEY in changes)) void windows().then((ids) => ids.forEach((id) => void refresh(id)));
    });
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

  return { install, connect, refresh, setSettings, recheckBadges };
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
    ownPageUrl: chrome.runtime.getURL("sidepanel.html"),
    async backgroundConnection() {
      const items = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY]);
      const all = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
      const id = typeof items[ACTIVE_CONNECTION_STORAGE_KEY] === "string" ? items[ACTIVE_CONNECTION_STORAGE_KEY] : all[0]?.id;
      const connection = all.find((item) => item.id === id);
      // 没令牌的直连当作没登录（chrome/AGENTS.md「连接 omem」）；经配对设备转的看它经过的那条
      if (!connection) return null;
      const direct = connection.kind === "peer" ? all.find((item) => item.id === connection.via) : connection;
      return direct?.token ? { connectionId: connection.id } : null;
    },
    setBadge(tabId, text) {
      void chrome.action.setBadgeText({ tabId, text }).catch(() => undefined);
      if (text) void chrome.action.setBadgeBackgroundColor({ tabId, color: "#3b5bdb" }).catch(() => undefined);
    },
    async globalBadgeBusy() {
      return !!(await chrome.action.getBadgeText({}));
    }
  };
}

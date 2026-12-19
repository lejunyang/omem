import { computed, onBeforeUnmount, onMounted, type Ref, ref, shallowRef, watch } from "vue";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY, loadDiagnosticConsole, saveDiagnosticConsole } from "../../shared/diagnostics/diagnostic-console";
import { type ClipDiagnostic, DIAGNOSTIC_CHANGED, type DiagnosticResponse, type DiagnosticSnapshot, type DiagnosticSummary } from "../../shared/diagnostics/diagnostic-messages";
import { redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";
import { diagnosticEntries, requestKey, samePage, withoutRemoved } from "../../shared/diagnostics/diagnostic-view";

// 侧边栏「诊断」页的数据（后台在 background/diagnostics/diagnostic-service.ts，消息在 shared/diagnostics/diagnostic-messages.ts）：
// - 跟着当前标签页：这个窗口切了标签页、当前页换了地址就换目标；后台广播 omem-diag:changed 时重读。
// - 摘要（几条报错、几条失败请求）一直读，导航角标靠它；条目列表（不截图的快照）只在这一页看得见时读，
//   连续的变化合并成一次（页面一秒报几十次错时不跟着刷几十次）。
// - 去掉的条目只记在这里（按 key），换了一页清空；发送时重新取一次带截图的快照，再剔掉去掉的。
// 侧边栏被当成普通标签页打开（开发、截图、测试）时，当前标签页就是它自己：这时用这个窗口里最近看过的网页。

const RELOAD_DELAY_MS = 400;

type Target = { id: number; url: string; windowId: number } | null;

function ask(message: { type: "omem-diag:summary" | "omem-diag:snapshot"; tabId: number; screenshot?: boolean }): Promise<DiagnosticResponse> {
  return chrome.runtime.sendMessage(message).then(
    (response: DiagnosticResponse | undefined) => response ?? { ok: false, error: "扩展后台没有回答，稍后再试。" },
    (error: unknown) => ({ ok: false, error: (error as Error).message })
  );
}

export function useDiagnostic(root: Ref<HTMLElement | undefined>) {
  const target = ref<Target>(null);
  /** 当前标签页不是网页（chrome:// 一类），或者这个窗口没有网页 */
  const notWeb = ref(false);
  const summary = ref<DiagnosticSummary | null>(null);
  const snapshot = shallowRef<ClipDiagnostic | null>(null);
  const listError = ref("");
  const loaded = ref(false);
  const loading = ref(false);
  /** 去掉的条目 key，按去掉的先后：撤销撤的是最后一次 */
  const removed = ref<string[]>([]);
  const consoleOn = ref(false);
  const visible = ref(false);
  let windowId: number | undefined;
  let timer = 0;
  let seq = 0;
  let reading = false;
  let pending = false;
  const ownPrefix = chrome.runtime.getURL("");

  const removedSet = computed(() => new Set(removed.value));
  const entries = computed(() => (snapshot.value ? diagnosticEntries(snapshot.value).filter((entry) => !removedSet.value.has(entry.key)) : []));
  const total = computed(() => (summary.value ? summary.value.errorCount + summary.value.failedRequestCount : 0));

  /** 这个窗口的当前网页；当前标签页是扩展自己的页面时，用最近看过的网页。 */
  async function findTarget(): Promise<Target> {
    const tabs = await chrome.tabs.query(windowId === undefined ? { currentWindow: true } : { windowId }).catch(() => [] as chrome.tabs.Tab[]);
    const active = tabs.find((tab) => tab.active);
    const web = (tab: chrome.tabs.Tab | undefined) => (tab?.id !== undefined && /^https?:\/\//.test(tab.url ?? "") ? { id: tab.id, url: tab.url!, windowId: tab.windowId } : null);
    if (active && !active.url?.startsWith(ownPrefix)) return web(active);
    const recent = tabs.filter((tab) => !tab.url?.startsWith(ownPrefix)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    return web(recent.find((tab) => web(tab)));
  }

  /** 读摘要；看得见时连条目一起读。只采用最新一次的结果。 */
  async function reload(): Promise<void> {
    clearTimeout(timer);
    timer = 0;
    const my = ++seq;
    reading = true;
    pending = false;
    try {
      await readTarget(my);
    } finally {
      if (my === seq) {
        reading = false;
        if (pending) schedule();
      }
    }
  }

  async function readTarget(my: number): Promise<void> {
    const next = await findTarget();
    if (my !== seq) return;
    if (!next) {
      target.value = null;
      notWeb.value = true;
      summary.value = null;
      snapshot.value = null;
      listError.value = "";
      removed.value = [];
      loaded.value = true;
      return;
    }
    // 换了一页：去掉的条目是上一页的，清掉；列表先空着等新的
    if (!target.value || target.value.id !== next.id || !samePage(target.value.url, next.url)) {
      removed.value = [];
      snapshot.value = null;
      loaded.value = false;
    }
    target.value = next;
    notWeb.value = false;
    const response = await ask({ type: visible.value ? "omem-diag:snapshot" : "omem-diag:summary", tabId: next.id, screenshot: false });
    if (my !== seq) return;
    if (response.ok) {
      summary.value = response.summary;
      if (response.snapshot) {
        snapshot.value = response.snapshot.diagnostic;
        listError.value = "";
        loaded.value = true;
      }
    } else if (visible.value) {
      // 快照取不到（没授权又没点过扩展图标、页面刚切走）：摘要可能还读得到，用来显示权限说明
      const fallback = await ask({ type: "omem-diag:summary", tabId: next.id });
      if (my !== seq) return;
      summary.value = fallback.ok ? fallback.summary : null;
      snapshot.value = null;
      listError.value = response.error;
      loaded.value = true;
    } else summary.value = null;
  }

  /** 合并一阵子里的多次变化，再读一次。 */
  function schedule(): void {
    // 持续轮询的页面可能一直有变化，不能每次都推迟到下一次空闲。
    // 获取同源代码可能比较慢。当前快照读完再补一次，避免连续的请求让每次结果都过期。
    if (reading) pending = true;
    else if (!timer) timer = window.setTimeout(() => void reload(), RELOAD_DELAY_MS);
  }

  async function refreshNow(): Promise<void> {
    loading.value = true;
    try {
      await reload();
    } finally {
      loading.value = false;
    }
  }

  /** 发送用：重新取一次快照（带截图时会截当前可视区），剔掉去掉的条目。 */
  async function snapshotForSend(withScreenshot: boolean): Promise<Pick<DiagnosticSnapshot, "diagnostic" | "screenshot">> {
    const tab = target.value;
    if (!tab) throw new Error("先切到要诊断的网页");
    // 截图和读取代码期间可能又有新请求。只发送点击那一刻列表里已有的请求。
    const shown = new Set(snapshot.value?.requests.map(requestKey));
    const response = await ask({ type: "omem-diag:snapshot", tabId: tab.id, screenshot: withScreenshot });
    if (!response.ok) throw new Error(response.error);
    if (!response.snapshot) throw new Error("没有取到这一页的诊断记录");
    if (tab.id !== target.value?.id || tab.url !== target.value.url || response.snapshot.diagnostic.page.url !== redactUrl(tab.url).slice(0, 2000)) {
      throw new Error("网页已经切换，请核对要发送的请求。");
    }
    snapshot.value = response.snapshot.diagnostic;
    const diagnostic = withoutRemoved(response.snapshot.diagnostic, removedSet.value);
    diagnostic.requests = diagnostic.requests.filter(row => shown.has(requestKey(row)));
    return { diagnostic, ...(withScreenshot && response.snapshot.screenshot ? { screenshot: response.snapshot.screenshot } : {}) };
  }

  function remove(key: string): void {
    if (!removed.value.includes(key)) removed.value = [...removed.value, key];
  }

  function undo(): void {
    removed.value = removed.value.slice(0, -1);
  }

  /** 授权这个站点：接口请求和报错缓冲都要它。要在点击里直接申请（侧边栏里的点击算用户手势）。 */
  async function grantSite(): Promise<void> {
    const tab = target.value;
    if (!tab) return;
    const url = new URL(tab.url);
    const granted = await chrome.permissions.request({ origins: [`${url.protocol}//${url.hostname}/*`] }).catch(() => false);
    if (granted) await refreshNow();
  }

  async function setConsole(on: boolean): Promise<void> {
    consoleOn.value = on;
    await saveDiagnosticConsole(on);
  }

  const onMessage = (message: unknown) => {
    const changed = message as { type?: string; tabId?: number } | null;
    if (changed?.type === DIAGNOSTIC_CHANGED && changed.tabId === target.value?.id) schedule();
  };
  const onActivated = (info: { tabId: number; windowId: number }) => {
    if (windowId === undefined || info.windowId === windowId) void reload();
  };
  const onUpdated = (tabId: number, change: { url?: string }) => {
    if (change.url && tabId === target.value?.id) void reload();
  };
  const onRemoved = (tabId: number) => {
    if (tabId === target.value?.id) void reload();
  };
  const onPermissions = () => schedule();
  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "local" && DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes) consoleOn.value = changes[DIAGNOSTIC_CONSOLE_STORAGE_KEY].newValue === true;
  };

  // 这一页看不看得见：常驻的页面切走时是 display:none（v-show），侧边栏整个被藏起来时也算看不见
  let observer: IntersectionObserver | null = null;
  watch(visible, (now) => now && void reload());

  onMounted(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.permissions.onAdded?.addListener(onPermissions);
    chrome.permissions.onRemoved?.addListener(onPermissions);
    chrome.storage.onChanged.addListener(onStorage);
    windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
    consoleOn.value = await loadDiagnosticConsole().catch(() => false);
    if (root.value) {
      observer = new IntersectionObserver((records) => (visible.value = records.some((record) => record.isIntersecting)));
      observer.observe(root.value);
    }
    await reload();
  });
  onBeforeUnmount(() => {
    ++seq;
    clearTimeout(timer);
    observer?.disconnect();
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    // @types/chrome 0.0.268 的权限事件没写 removeListener，运行时有
    (chrome.permissions.onAdded as unknown as chrome.events.Event<() => void> | undefined)?.removeListener(onPermissions);
    (chrome.permissions.onRemoved as unknown as chrome.events.Event<() => void> | undefined)?.removeListener(onPermissions);
    chrome.storage.onChanged.removeListener(onStorage);
  });

  return { target, notWeb, summary, snapshot, entries, total, listError, loaded, loading, removed, consoleOn, refreshNow, snapshotForSend, remove, undo, grantSite, setConsole };
}

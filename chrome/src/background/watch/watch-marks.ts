import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, originPattern } from "../../shared/connections.ts";
import type { WatchMark } from "../../inject/watch-marks.ts";
import { isWatchLocateMessage, normalizeWatchLocate, WATCH_LOCATE_MISSING, WATCH_MARKS_PORT, type WatchMarksHello } from "../../shared/watch/watch-messages.ts";
import { highlightLocator } from "./watch-page.ts";
import { loadWatchOverlay, normalizeWatchOverlay, WATCH_OVERLAY_STORAGE_KEY } from "../../shared/watch/watch-overlay.ts";
import { publicWatchTask, WATCH_TASKS_KEY, watchTaskStore, watchUrl, type WatchTask } from "../../shared/watch/watch-task.ts";
import { WATCH_STATE_LABELS, watchShownState } from "../../shared/watch/watch-view.ts";
import { activeWatchConnection, belongsToWatchConnection } from "./watch-omem.ts";

// 页面上观察的标记由谁画、画在哪：
// - 侧边栏开着时（「观察」页常驻，经 WATCH_MARKS_PORT 连过来报窗口），在那个窗口当前的网页上画；侧边栏关了（端口断开）就撤。
// - 管理页打开“侧边栏关着也显示”（omem.watch.overlay）时，每个窗口当前的网页都画。
// - 只在有站点权限的页面上画（不为它弹授权），无痕窗口不画；任务、连接、设置变了，切了标签页、页面加载完都重画一次。
// 页面里的脚本是 inject/watch-marks.js；它找不到元素就不画，也不计找不到（找不到的次数只由定时检查算）。

const MARKS_FILE = "inject/watch-marks.js";

/** 标记的胶囊点：正常绿、找不到等要留意的暖色、失效红、暂停和规则已停灰 */
export function markFor(task: WatchTask): WatchMark {
  const shown = watchShownState(task);
  const dot = shown === "ok" ? "ok" : shown === "invalid" ? "danger" : shown === "paused" || shown === "rule_stopped" ? "muted" : "warn";
  return { id: task.id, label: task.label, locator: task.locator, dot, title: `${task.condition} · ${WATCH_STATE_LABELS[shown]}` };
}

export function createWatchMarksService() {
  const sideWindows = new Map<chrome.runtime.Port, number>();
  /** 画过标记的标签页 → 所在窗口：换了标签页、侧边栏关了时去那里撤 */
  const drawn = new Map<number, number>();
  let always = false;
  let running: Promise<void> | null = null;
  let again = false;
  const ownPrefix = chrome.runtime.getURL("");

  const web = (tab: chrome.tabs.Tab | undefined): tab is chrome.tabs.Tab & { id: number } =>
    typeof tab?.id === "number" && !tab.incognito && /^https?:\/\//.test(tab.url ?? "");

  /** 窗口当前的网页；当前标签页是扩展自己的页面（侧边栏被当成普通标签页打开：开发、截图、测试）时用最近看过的网页。 */
  async function targetTab(windowId: number): Promise<(chrome.tabs.Tab & { id: number }) | undefined> {
    const tabs = await chrome.tabs.query({ windowId }).catch(() => [] as chrome.tabs.Tab[]);
    const active = tabs.find((tab) => tab.active);
    if (active && !active.url?.startsWith(ownPrefix)) return web(active) ? active : undefined;
    return tabs.filter((tab) => !tab.url?.startsWith(ownPrefix) && web(tab)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)).find(web);
  }

  async function paint(tabId: number, marks: WatchMark[]): Promise<void> {
    await chrome.scripting.executeScript({ target: { tabId }, files: [MARKS_FILE] });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (items: WatchMark[]) => (globalThis as typeof globalThis & { __omemWatchMarks?: { set(marks: WatchMark[]): number } }).__omemWatchMarks?.set(items),
      args: [marks]
    });
  }

  async function clear(tabId: number): Promise<void> {
    drawn.delete(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => (globalThis as typeof globalThis & { __omemWatchMarks?: { set(marks: unknown[]): number } }).__omemWatchMarks?.set([])
    }).catch(() => undefined);
  }

  async function run(): Promise<void> {
    const windowIds = new Set(sideWindows.values());
    if (always) for (const window of await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => [] as chrome.windows.Window[])) if (typeof window.id === "number") windowIds.add(window.id);
    const connection = await activeWatchConnection().catch(() => ({}) as Awaited<ReturnType<typeof activeWatchConnection>>);
    const tasks = connection.owner ? (await watchTaskStore(chrome.storage.local).read().catch(() => [])).filter((task) => belongsToWatchConnection(task, connection)).map(publicWatchTask) : [];
    const keep = new Set<number>();
    for (const windowId of windowIds) {
      const tab = await targetTab(windowId);
      if (!tab) continue;
      const url = watchUrl(tab.url);
      const marks = tasks.filter((task) => url && watchUrl(task.url) === url && task.state !== "no_permission").map(markFor);
      if (!marks.length) continue;
      const allowed = await chrome.permissions.contains({ origins: [originPattern(tab.url!)] }).catch(() => false);
      if (!allowed) continue;
      try {
        await paint(tab.id, marks);
        drawn.set(tab.id, windowId);
        keep.add(tab.id);
      } catch {
        // 页面正在跳转、是浏览器不让注入的页面：这次不画，下一次页面加载完再来
      }
    }
    for (const tabId of [...drawn.keys()]) if (!keep.has(tabId)) await clear(tabId);
  }

  /** 合并连续的触发：正在画时又来了，画完再画一次（只多画一次）。 */
  function refresh(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await run().catch(() => undefined);
      } while (again);
    })().finally(() => (running = null));
    return running;
  }

  function install(): void {
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== WATCH_MARKS_PORT || port.sender?.id !== chrome.runtime.id || !port.sender.url?.startsWith(ownPrefix)) return;
      port.onMessage.addListener((raw: unknown) => {
        const message = raw as Partial<WatchMarksHello> | null;
        if (message?.type === "omem-watch:marks-window" && typeof message.windowId === "number") {
          sideWindows.set(port, message.windowId);
          void refresh();
        }
      });
      port.onDisconnect.addListener(() => {
        sideWindows.delete(port);
        void refresh();
      });
    });
    // 按 omem 给的定位标出一块（别的浏览器建的任务、「这一页」的观察项）：只认扩展自己的页面，形状不对的不做
    chrome.runtime.onMessage.addListener((raw: unknown, sender, reply) => {
      if (!isWatchLocateMessage(raw)) return;
      const message = normalizeWatchLocate(raw);
      if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(ownPrefix) || !message) {
        reply({ ok: false, error: "定位不对，没有标出来" });
        return;
      }
      void highlightLocator(message.tabId, message.url, message.locator).then(reply, () => reply({ ok: false, error: WATCH_LOCATE_MISSING }));
      return true;
    });
    chrome.tabs.onActivated.addListener(() => void refresh());
    chrome.tabs.onUpdated.addListener((_tabId, change) => {
      if (change.status === "complete" || change.url) void refresh();
    });
    chrome.tabs.onRemoved.addListener((tabId) => drawn.delete(tabId));
    chrome.permissions.onAdded?.addListener(() => void refresh());
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (WATCH_OVERLAY_STORAGE_KEY in changes) always = normalizeWatchOverlay(changes[WATCH_OVERLAY_STORAGE_KEY].newValue).always;
      if ([WATCH_TASKS_KEY, WATCH_OVERLAY_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY].some((key) => key in changes)) void refresh();
    });
    void loadWatchOverlay(chrome.storage.local).then((settings) => {
      always = settings.always;
      if (always) void refresh();
    }).catch(() => undefined);
  }

  return { install, refresh };
}

import type { WatchPageAction } from "../../inject/watch.ts";
import { originPattern } from "../../shared/connections.ts";
import { WATCH_LOCATE_MISSING, type WatchLocateResponse } from "../../shared/watch/watch-messages.ts";
import { watchUrl, type WatchLocator, type WatchTask } from "../../shared/watch/watch-task.ts";
import { WATCH_TEXT_MAX, type WatchText } from "../../shared/watch/watch-text.ts";

export type WatchRead =
  | { kind: "read"; value: WatchText }
  | { kind: "missing"; reason: string }
  | { kind: "skipped" }
  | { kind: "no_permission" }
  | { kind: "deferred" };

const PAGE_WAIT_MS = 15_000;
const PAGE_POLL_MS = 250;
const MISSING = { kind: "missing", reason: "找不到要观察的元素" } as const;
const REDIRECTED = { kind: "missing", reason: "页面跳到了其他站点，可能需要登录" } as const;
const TIMED_OUT = { kind: "missing", reason: "后台页面在 15 秒内没有加载出要观察的元素" } as const;

function hasPermission(url: string): Promise<boolean> {
  return chrome.permissions.contains({ origins: [originPattern(url)] });
}

function matchesTab(tab: chrome.tabs.Tab | undefined, url: string): tab is chrome.tabs.Tab & { id: number } {
  return !!tab && typeof tab.id === "number" && !tab.incognito && watchUrl(tab.url) === watchUrl(url);
}

function isWatchText(raw: unknown): raw is WatchText {
  const value = raw as Partial<WatchText> | null;
  return typeof value?.text === "string" && value.text.length <= WATCH_TEXT_MAX &&
    typeof value.hash === "string" && /^[a-f0-9]{32}$/.test(value.hash) && typeof value.truncated === "boolean";
}

/** 先加载隔离世界脚本，然后只向同一个文档传参。网页的返回值只作为材料。 */
async function invoke(tabId: number, task: Pick<WatchTask, "url" | "locator">, action: WatchPageAction): Promise<unknown> {
  const [injected] = await chrome.scripting.executeScript({ target: { tabId }, files: ["inject/watch.js"], injectImmediately: true });
  if (!injected?.documentId) return null;
  const [result] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [injected.documentId] },
    injectImmediately: true,
    func: (locator: WatchTask["locator"], pageAction: WatchPageAction, url: string) =>
      (globalThis as typeof globalThis & {
        __omemWatch?: (locator: WatchTask["locator"], action: WatchPageAction, url: string) => unknown;
      }).__omemWatch?.(locator, pageAction, url),
    args: [task.locator, action, task.url]
  });
  return result?.result;
}

function foreignHost(tab: chrome.tabs.Tab | undefined, url: string): boolean {
  const current = watchUrl(tab?.url);
  return !!current && new URL(current).hostname !== new URL(url).hostname;
}

async function readTab(tabId: number, task: Pick<WatchTask, "url" | "locator">): Promise<WatchRead> {
  const value = await invoke(tabId, task, "read").catch(() => null);
  if (isWatchText(value)) return { kind: "read", value: { text: value.text, hash: value.hash, truncated: value.truncated } };
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (foreignHost(tab, task.url)) return REDIRECTED;
  if (!(await hasPermission(task.url))) return { kind: "no_permission" };
  return MISSING;
}

export function createWatchPageReader() {
  // 一个批次可能有三项并行。临时标签页只借给创建者，其他到期项下次闹钟再试。
  let opening = false;
  let temporaryTabId: number | undefined;

  async function tabFor(url: string, tabId?: number) {
    if (tabId !== undefined) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      return matchesTab(tab, url) && tabId !== temporaryTabId ? tab : undefined;
    }
    const tabs = await chrome.tabs.query({});
    return tabs.find((tab): tab is chrome.tabs.Tab & { id: number } => tab.id !== temporaryTabId && matchesTab(tab, url));
  }

  async function waitForElement(id: number, task: WatchTask, deadline: number): Promise<WatchRead> {
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(id).catch(() => undefined);
      if (!tab) return MISSING;
      if (tab.status === "complete") {
        if (foreignHost(tab, task.url)) return REDIRECTED;
        if (matchesTab(tab, task.url)) {
          const result = await readTab(id, task);
          if (result.kind !== "missing" || result.reason === REDIRECTED.reason) return result;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(PAGE_POLL_MS, Math.max(0, deadline - Date.now()))));
    }
    return TIMED_OUT;
  }

  async function readBackground(task: WatchTask): Promise<WatchRead> {
    opening = true;
    const deadline = Date.now() + PAGE_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { id } = await chrome.tabs.create({ url: task.url, active: false });
      if (id === undefined) return MISSING;
      temporaryTabId = id;
      // chrome.scripting 的回包也可能挂住。到时间先关临时页，迟到的结果不会作为观测使用。
      const timeout = new Promise<WatchRead>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
      });
      return await Promise.race([waitForElement(id, task, deadline), timeout]);
    } finally {
      clearTimeout(timer);
      if (temporaryTabId !== undefined) await chrome.tabs.remove(temporaryTabId).catch(() => undefined);
      temporaryTabId = undefined;
      opening = false;
    }
  }

  return {
    async capture(task: Pick<WatchTask, "url" | "locator">, tabId?: number): Promise<WatchRead> {
      if (!(await hasPermission(task.url))) return { kind: "no_permission" };
      const tab = await tabFor(task.url, tabId);
      return tab ? readTab(tab.id, task) : { kind: "skipped" };
    },
    async read(task: WatchTask): Promise<WatchRead> {
      if (!(await hasPermission(task.url))) return { kind: "no_permission" };
      const tab = await tabFor(task.url);
      if (tab) return readTab(tab.id, task);
      if (task.whenClosed === "skip") return { kind: "skipped" };
      if (opening) return { kind: "deferred" };
      return readBackground(task);
    },
    async highlight(task: WatchTask, tabId?: number): Promise<boolean> {
      if (!(await hasPermission(task.url))) throw new Error("请先授权这个站点");
      const tab = await tabFor(task.url, tabId);
      if (!tab) throw new Error("请先打开要观察的页面");
      return await invoke(tab.id, task, "highlight") === true;
    },
    async tabUrl(tabId: number): Promise<string | undefined> {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      return tab && !tab.incognito ? tab.url : undefined;
    }
  };
}

/**
 * 按定位在一个标签页上标出一块（滚过去、闪一下虚线框），不经过本地任务：「观察」页里别的浏览器建的任务、
 * 「这一页」列出的观察项用（定位来自 omem）。只在地址相同、有站点权限、不是无痕的标签页上做；
 * 页面里只跑 inject/watch.js 的 highlight（安全的查找函数 locateWatchElement），找不到就如实说。
 */
export async function highlightLocator(tabId: number, url: string, locator: WatchLocator): Promise<WatchLocateResponse> {
  if (!(await hasPermission(url).catch(() => false))) return { ok: false, error: "请先授权这个站点" };
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!matchesTab(tab, url)) return { ok: false, error: "请先打开要观察的页面" };
  const found = await invoke(tabId, { url, locator }, "highlight").catch(() => null);
  return found === true ? { ok: true, highlighted: true } : { ok: false, error: WATCH_LOCATE_MISSING };
}

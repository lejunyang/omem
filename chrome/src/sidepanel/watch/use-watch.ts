import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { originPattern } from "../../shared/connections";
import { getStorageItems } from "../../shared/extension-storage";
import type { PickResponse } from "../../shared/pick/pick-messages";
import {
  normalizeWatchRequest,
  WATCH_CHANGED,
  WATCH_MARKS_PORT,
  WATCH_LOCATE_MISSING,
  WATCH_REQUEST_KEY,
  type WatchMarksHello,
  type WatchMessage,
  type WatchOutcome,
  type WatchResponse
} from "../../shared/watch/watch-messages";
import type { ElsewhereWatch, WatchPatch, WatchTask } from "../../shared/watch/watch-task";
import { groupWatchTasks, watchNavStatus } from "../../shared/watch/watch-view";
import { locateWatch } from "./watch-locate";

// 侧边栏「观察」页的数据和动作（后台 background/watch/watch-service.ts，消息 shared/watch/watch-messages.ts）：
// - 全部任务（当前连接的）和“这一页上的”（后台按当前标签页的地址列出）；后台广播 omem-watch:changed 时重读。
// - 跟着当前标签页走（这个窗口切了标签页、换了地址）；侧边栏被当成普通标签页打开时用这个窗口里最近看过的网页（同诊断页）。
// - 连着 omem-watch:marks 告诉后台“侧边栏开着、在哪个窗口”，后台在当前网页上画观察的标记；页面卸载（侧边栏关了）端口就断。
// - 页面上点了标记的胶囊、「观察这里」时站点没授权：后台写 omem.watch.request（session），这里读出来定位那一条、给授权按钮。

type Target = { id: number; url: string; windowId: number } | null;
type Success = Extract<WatchResponse, { ok: true }>;

async function ask(message: WatchMessage): Promise<Success> {
  const response = (await chrome.runtime.sendMessage(message).catch((error: unknown) => ({ ok: false, error: (error as Error).message }))) as WatchResponse | undefined;
  if (!response) throw new Error("扩展后台没有回答，稍后再试。");
  if (!response.ok) throw new Error(response.error);
  return response;
}

/** 等一个新开的标签页加载完（最多 15 秒），再在上面高亮、进入选择。 */
async function waitForTab(tabId: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) throw new Error("那个页面被关掉了");
    if (tab.status === "complete") return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export function useWatch() {
  const tasks = ref<WatchTask[]>([]);
  /** omem 上有、这台浏览器没有的（别的浏览器建的）：只读，可以接手 */
  const elsewhere = ref<ElsewhereWatch[]>([]);
  const hereIds = ref<Set<string>>(new Set());
  const target = ref<Target>(null);
  const loaded = ref(false);
  const error = ref("");
  const now = ref(Date.now());
  /** 要定位的那一条（点了页面上的胶囊、提示上的“去侧边栏看”） */
  const focus = ref<{ id: string; at: number } | null>(null);
  /** 「观察这里」时没授权的站点：这里给一个授权按钮 */
  const grantOrigin = ref<string | null>(null);
  let windowId: number | undefined;
  let port: chrome.runtime.Port | null = null;
  let closed = false;
  let retry = 0;
  let clock = 0;
  let seq = 0;
  const ownPrefix = chrome.runtime.getURL("");

  // 别处建的按地址一样分进“这一页上的”“别的页面”，排在本地的后面
  const groups = computed(() => groupWatchTasks<WatchTask | ElsewhereWatch>([...tasks.value, ...elsewhere.value], hereIds.value));
  const navStatus = computed(() => watchNavStatus(tasks.value, groups.value.here.length));

  async function findTarget(): Promise<Target> {
    const all = await chrome.tabs.query(windowId === undefined ? { currentWindow: true } : { windowId }).catch(() => [] as chrome.tabs.Tab[]);
    const web = (tab: chrome.tabs.Tab | undefined) => (tab?.id !== undefined && /^https?:\/\//.test(tab.url ?? "") ? { id: tab.id, url: tab.url!, windowId: tab.windowId } : null);
    const active = all.find((tab) => tab.active);
    if (active && !active.url?.startsWith(ownPrefix)) return web(active);
    const recent = all.filter((tab) => !tab.url?.startsWith(ownPrefix)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    return web(recent.find((tab) => web(tab)));
  }

  async function reload(): Promise<void> {
    const my = ++seq;
    try {
      const next = await findTarget();
      const [all, here] = await Promise.all([
        ask({ type: "omem-watch:list" }),
        next ? ask({ type: "omem-watch:list", tabId: next.id }) : Promise.resolve({ ok: true, tasks: [] } as Success)
      ]);
      if (my !== seq) return;
      target.value = next;
      tasks.value = "tasks" in all ? all.tasks : [];
      elsewhere.value = "tasks" in all ? all.elsewhere ?? [] : [];
      hereIds.value = new Set("tasks" in here ? [...here.tasks, ...(here.elsewhere ?? [])].map((task) => task.id) : []);
      error.value = "";
    } catch (failure) {
      if (my === seq) error.value = (failure as Error).message;
    } finally {
      if (my === seq) loaded.value = true;
    }
  }

  // ---------- 动作 ----------

  async function check(id: string): Promise<{ task: WatchTask; outcome?: WatchOutcome }> {
    const response = await ask({ type: "omem-watch:check", id });
    if (!("task" in response)) throw new Error("没有拿到检查结果");
    return { task: response.task, outcome: response.outcome };
  }

  async function setPaused(id: string, paused: boolean): Promise<void> {
    await ask({ type: "omem-watch:pause", id, paused });
  }

  async function update(id: string, patch: WatchPatch): Promise<void> {
    await ask({ type: "omem-watch:update", id, patch });
  }

  async function remove(id: string): Promise<void> {
    await ask({ type: "omem-watch:delete", id });
  }

  /** 这一页上的直接用当前标签页；别的页面的先打开那一页（新标签页，切过去），等它加载完。 */
  async function tabFor(task: Pick<WatchTask, "id" | "url">): Promise<number> {
    if (target.value && hereIds.value.has(task.id)) return target.value.id;
    const opened = await chrome.tabs.create({ url: task.url, active: true, ...(windowId === undefined ? {} : { windowId }) });
    if (opened.id === undefined) throw new Error("没能打开那个页面");
    await waitForTab(opened.id);
    return opened.id;
  }

  /** 看看观察的是哪一块：在页面上闪一下那块的虚线框（后台 omem-watch:highlight） */
  async function highlight(task: Pick<WatchTask, "id" | "url">): Promise<void> {
    const tabId = await tabFor(task);
    // 刚打开的页面，内容可能还在加载：找不到就隔一会儿再试几次
    let last: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await ask({ type: "omem-watch:highlight", id: task.id, tabId });
        return;
      } catch (failure) {
        last = failure;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    throw last;
  }

  /**
   * 别处建的任务在当前页上标出来：只在当前页就是它登记的那一页时（不替本人开页面），按 omem 给的定位找，
   * 找不到如实说（后台的 WATCH_LOCATE_MISSING）。
   */
  async function locate(task: ElsewhereWatch): Promise<void> {
    if (!task.locator) throw new Error(WATCH_LOCATE_MISSING);
    const tab = target.value;
    if (!tab || !hereIds.value.has(task.id)) throw new Error("先切到这一条登记的那个页面");
    await locateWatch(tab.id, task.url, task.locator);
  }

  /**
   * 也在这台浏览器上观察（别处建的任务）：在原页面上按 omem 登记的定位读一次基线，接成本地任务。
   * omem 没给定位、或者这台浏览器上的页面里找不到唯一的那一块：转成「重新选一块」，返回 "pick"（本人在页面上选好就接手）。
   */
  async function adopt(task: ElsewhereWatch): Promise<"adopted" | "pick"> {
    if (!task.locator) {
      await relocate(task);
      return "pick";
    }
    const tabId = await tabFor(task);
    try {
      await ask({ type: "omem-watch:adopt", id: task.id, tabId });
      return "adopted";
    } catch (failure) {
      if (!/重新选一块/.test((failure as Error).message)) throw failure;
      await relocate(task);
      return "pick";
    }
  }

  /** 重新选一块：在原页面上进入「选择」，工具条上的按钮变成「换成这一块」 */
  async function relocate(task: Pick<WatchTask, "id" | "url" | "label">): Promise<void> {
    const tabId = await tabFor(task);
    const response = (await chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId, relocate: { id: task.id, label: task.label } }).catch(() => undefined)) as PickResponse | undefined;
    if (!response?.ok) throw new Error(response?.needsPermission ? "没有这个页面的权限：先授权这个站点" : response?.error || "这个页面上不能选元素");
    await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  }

  /** 空状态的「去选一块」：在当前网页上进入「选择」 */
  async function startPick(): Promise<void> {
    const tab = target.value ?? (await findTarget());
    if (!tab) throw new Error("先切到要观察的网页");
    const response = (await chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: tab.id }).catch(() => undefined)) as PickResponse | undefined;
    if (!response?.ok) throw new Error(response?.needsPermission ? "从侧边栏开始要这个站点的权限：点工具栏的 omem 图标或按 Alt+Shift+X 开始选" : response?.error || "这个页面上不能选元素");
    await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
  }

  /** 授权站点：要在点击里直接申请（侧边栏里的点击算用户手势）。授权以后立刻重看一次没权限的任务。 */
  async function grant(origin: string): Promise<boolean> {
    const granted = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
    if (!granted) return false;
    if (grantOrigin.value === origin) grantOrigin.value = null;
    for (const task of tasks.value) {
      if (task.state === "no_permission" && originOf(task.url) === origin) await check(task.id).catch(() => undefined);
    }
    await reload();
    return true;
  }

  // ---------- 监听 ----------

  function applyRequest(raw: unknown): void {
    const request = normalizeWatchRequest(raw, windowId, Date.now());
    if (!request) return;
    if (request.focus) focus.value = { id: request.focus, at: request.at };
    if (request.grantOrigin) grantOrigin.value = request.grantOrigin;
  }

  const onMessage = (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === WATCH_CHANGED) void reload();
  };
  const onActivated = (info: { windowId: number }) => {
    if (windowId === undefined || info.windowId === windowId) void reload();
  };
  const onUpdated = (_tabId: number, change: { url?: string; status?: string }) => {
    if (change.url || change.status === "complete") void reload();
  };
  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === "session" && WATCH_REQUEST_KEY in changes) applyRequest(changes[WATCH_REQUEST_KEY].newValue);
  };
  const onPermissions = () => void reload();

  function connectMarks(): void {
    if (closed || windowId === undefined) return;
    try {
      port = chrome.runtime.connect({ name: WATCH_MARKS_PORT });
    } catch {
      return;
    }
    port.onDisconnect.addListener(() => {
      port = null;
      if (closed) return;
      // service worker 被浏览器停掉时端口也会断：隔一会儿重连，后台重画
      window.clearTimeout(retry);
      retry = window.setTimeout(connectMarks, 1000);
    });
    port.postMessage({ type: "omem-watch:marks-window", windowId } satisfies WatchMarksHello);
  }

  onMounted(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.storage.onChanged.addListener(onStorage);
    chrome.permissions.onAdded?.addListener(onPermissions);
    windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
    clock = window.setInterval(() => (now.value = Date.now()), 30_000);
    connectMarks();
    if (chrome.storage.session) {
      const items = await getStorageItems(chrome.storage.session, [WATCH_REQUEST_KEY]).catch(() => ({}) as Record<string, unknown>);
      applyRequest(items[WATCH_REQUEST_KEY]);
    }
    await reload();
  });
  onBeforeUnmount(() => {
    closed = true;
    window.clearTimeout(retry);
    window.clearInterval(clock);
    port?.disconnect();
    chrome.runtime.onMessage.removeListener(onMessage);
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.storage.onChanged.removeListener(onStorage);
    (chrome.permissions.onAdded as unknown as chrome.events.Event<() => void> | undefined)?.removeListener(onPermissions);
  });

  return { tasks, elsewhere, groups, hereIds, target, loaded, error, now, focus, grantOrigin, navStatus, reload, check, setPaused, update, remove, highlight, locate, relocate, adopt, startPick, grant };
}

/** 任务所在站点的授权模式（和后台检查用的同一个：协议 + 主机，不带端口） */
export function originOf(url: string): string {
  try {
    return originPattern(url);
  } catch {
    return "";
  }
}

export type WatchContext = ReturnType<typeof useWatch>;

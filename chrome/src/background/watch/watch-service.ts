import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, originPattern } from "../../shared/connections.ts";
import {
  isWatchMessage, isWatchPageMessage, WATCH_CHANGED, WATCH_REQUEST_KEY, type WatchCreateInput, type WatchMessage, type WatchOutcome, type WatchPageMessage,
  type WatchPageResponse, type WatchPrepare, type WatchResponse, type WatchSideRequest
} from "../../shared/watch/watch-messages.ts";
import {
  elsewhereWatchStore, locatorFromElement, publicWatchTask, WATCH_CONDITION_MAX, WATCH_LABEL_MAX, WATCH_MAX_TASKS, watchAddress, watchInterval, watchTaskStore, watchUrl,
  type ElsewhereWatch, type StoredWatchTask, type WatchLocator, type WatchPatch, type WatchTask
} from "../../shared/watch/watch-task.ts";
import { watchWeakness } from "../../shared/watch/watch-view.ts";
import { openSidepanel } from "../sidepanel-service.ts";
import { observeWatch, reportWatch, selectWatchBatch, watchOffline, watchOnline, type WatchTicket } from "./watch-checks.ts";
import { activeWatchConnection, belongsToWatchConnection, elsewhereWatches, newWatchId, reconcileWatches, type RemoteWatch, type WatchConnection } from "./watch-omem.ts";
import { createWatchPageReader } from "./watch-page.ts";

export const WATCH_ALARM = "omem.watch.minute";
const DISCONNECTED = "请先连接 omem，再管理观察任务";

export interface WatchServiceDeps {
  store: ReturnType<typeof watchTaskStore>;
  /** omem 上有、本地没有的任务（session 区；测试里可以不给，当作没有） */
  elsewhere?: ReturnType<typeof elsewhereWatchStore>;
  reader: ReturnType<typeof createWatchPageReader>;
  connection(): Promise<WatchConnection>;
  now(): number;
  newId(): string;
  broadcast(): void;
}

function validatedPatch(patch: WatchPatch | undefined): WatchPatch {
  const next: WatchPatch = {};
  if (typeof patch?.label === "string" && patch.label.trim()) next.label = patch.label.trim().slice(0, WATCH_LABEL_MAX);
  if (typeof patch?.condition === "string" && patch.condition.trim()) next.condition = patch.condition.trim().slice(0, WATCH_CONDITION_MAX);
  if (typeof patch?.intervalMinutes === "number" && Number.isFinite(patch.intervalMinutes)) next.intervalMinutes = watchInterval(patch.intervalMinutes);
  if (patch?.whenClosed === "skip" || patch?.whenClosed === "open_background") next.whenClosed = patch.whenClosed;
  if (typeof patch?.paused === "boolean") next.paused = patch.paused;
  if (!Object.keys(next).length) throw new Error("请填写要修改的任务设置");
  return next;
}

export function createWatchService(deps: WatchServiceDeps = chromeDeps()) {
  let tail: Promise<unknown> = Promise.resolve();
  let tickRunning = false;
  let needsSync = true;

  /** 编辑、连接切换、检查批次共用写入队列，检查过程中收到删除不会再把旧快照写回来。 */
  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run);
    tail = result.catch(() => undefined);
    return result;
  }

  async function save(before: StoredWatchTask[], after: StoredWatchTask[]): Promise<void> {
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    await deps.store.write(after);
    deps.broadcast();
  }

  /** 连接失败时保留材料和待发正文，由闹钟重试对账。GET 成功后才根据缺席项判断删除。 */
  async function sync(tasks: StoredWatchTask[], connection: WatchConnection): Promise<StoredWatchTask[]> {
    let next = tasks;
    let rows: RemoteWatch[] | undefined;
    try {
      next = await reconcileWatches(tasks, connection, (list) => { rows = list; });
      needsSync = !connection.api;
    } catch {
      needsSync = true;
    }
    next = next.map((task) => {
      if (!belongsToWatchConnection(task, connection)) return task;
      if (needsSync) return watchOffline(task);
      return task.pendingChange || task.pendingCheck ? task : watchOnline(task);
    });
    await save(tasks, next);
    // GET 成功了才重写“别处的”：断线时保留上次看到的
    if (rows && connection.owner && deps.elsewhere) {
      await deps.elsewhere.write(connection.owner, elsewhereWatches(rows, next.filter((task) => belongsToWatchConnection(task, connection))));
    }
    return next;
  }

  function refresh() {
    return enqueue(async () => {
      await sync(await deps.store.read(), await deps.connection());
      deps.broadcast();
    });
  }

  /** 读页按批次限并发。先存新观测，再一起发新报告和此前的待发报告，按任务各自确认。 */
  async function runBatch(tasks: StoredWatchTask[], batch: WatchTicket[], connection: WatchConnection) {
    const observed = await Promise.all(batch.map(async ({ task, check }) => {
      if (!check) return { task, outcome: "skipped" as WatchOutcome };
      const read = await deps.reader.read(task).catch(() => ({ kind: "missing", reason: "Chrome 没能读取要观察的页面" } as const));
      return observeWatch(task, read, deps.now());
    }));
    const replace = (entries: StoredWatchTask[]) => {
      const byTask = new Map(batch.map(({ task }, index) => [task, entries[index]]));
      return tasks.map((task) => byTask.get(task) ?? task);
    };
    const current = replace(observed.map(({ task }) => task));
    await save(tasks, current);
    const settled = await Promise.all(observed.map(({ task }) => reportWatch(task, needsSync ? undefined : connection.api)));
    if (settled.some((task) => task.pendingChange || task.pendingCheck)) needsSync = true;
    await save(current, replace(settled));
    return settled.map((task, index) => ({ task: publicWatchTask(task), outcome: observed[index].outcome }));
  }

  async function tick(): Promise<void> {
    if (tickRunning) return;
    tickRunning = true;
    try {
      await enqueue(async () => {
        const connection = await deps.connection();
        const stored = await deps.store.read();
        const tasks = needsSync && (connection.api || stored.length) ? await sync(stored, connection) : stored;
        const current = tasks.filter((task) => belongsToWatchConnection(task, connection));
        const batch = selectWatchBatch(current, deps.now());
        if (batch.length) await runBatch(tasks, batch, connection);
      });
    } finally {
      tickRunning = false;
    }
  }

  /** 别处的任务：本地已经有同 id 的（刚接手的）不再列 */
  async function readElsewhere(connection: WatchConnection, current: StoredWatchTask[]): Promise<ElsewhereWatch[]> {
    const ids = new Set(current.map((task) => task.id));
    return ((await deps.elsewhere?.read(connection.owner)) ?? []).filter((task) => !ids.has(task.id));
  }

  /**
   * 也在这台浏览器上观察：在已打开的原页面上按定位读一次基线，用同一个 id 重新登记（omem 那边是更新，规则、暂停不变），
   * 存成本地任务并补报一次 ok。locator 不给就用 omem 登记的；读不到唯一的一块时让本人重新选。
   */
  async function adopt(id: string, tab: { id: number; url: string }, tasks: StoredWatchTask[], connection: WatchConnection, locator?: WatchLocator): Promise<WatchTask> {
    if (!connection.api || !connection.owner) throw new Error(DISCONNECTED);
    const current = tasks.filter((task) => belongsToWatchConnection(task, connection));
    const remote = (await readElsewhere(connection, current)).find((task) => task.id === id);
    if (!remote) throw new Error("这个观察任务已经不在了");
    if (tasks.length >= WATCH_MAX_TASKS) throw new Error("这个浏览器最多观察 20 块内容");
    if (watchUrl(tab.url) !== watchUrl(remote.url)) throw new Error("这是另一个页面：请在原来观察的页面上接手");
    const use = locator ?? remote.locator;
    if (!use) throw new Error("omem 上没有这一块的位置：在那个页面上重新选一块");
    const read = await deps.reader.capture({ url: remote.url, locator: use }, tab.id);
    if (read.kind === "no_permission") throw new Error("请先授权这个站点");
    if (read.kind !== "read") throw new Error("在这个页面上找不到唯一的这一块：重新选一块");
    const at = deps.now();
    const { elsewhere: _elsewhere, locator: _locator, ...fields } = remote;
    const task: StoredWatchTask = {
      ...fields, locator: use, owner: connection.owner,
      baselineText: read.value.text, baselineHash: read.value.hash, baselineTruncated: read.value.truncated,
      state: "ok", stateReason: undefined, missingCount: 0, lastCheckedAt: at, lastAttemptAt: at,
      // 别处的那次变化没有新旧文字，这台浏览器从现在的样子开始比
      lastChange: undefined, pendingCheck: { at, state: "ok" }
    };
    const { ruleId } = await connection.api.register(task);
    const reported = await reportWatch({ ...task, ruleId }, connection.api);
    await save(tasks, [...tasks, reported]);
    if (deps.elsewhere) await deps.elsewhere.write(connection.owner, (await deps.elsewhere.read(connection.owner)).filter((item) => item.id !== id));
    return publicWatchTask(reported);
  }

  async function create(input: WatchCreateInput, tasks: StoredWatchTask[], connection: WatchConnection): Promise<WatchResponse> {
    if (!connection.api || !connection.owner) throw new Error("请先连接 omem，再观察这里");
    if (tasks.length >= WATCH_MAX_TASKS) throw new Error("这个浏览器最多观察 20 块内容");
    const url = watchAddress(typeof input?.url === "string" ? input.url : undefined);
    const locator = locatorFromElement(input?.element);
    const condition = typeof input?.condition === "string" ? input.condition.trim().slice(0, WATCH_CONDITION_MAX) : "";
    if (!url || !locator) throw new Error("请在网页上重新选择要观察的元素");
    if (!condition) throw new Error("请写一句什么变化值得提醒");
    if (input.whenClosed !== "skip" && input.whenClosed !== "open_background") throw new Error("请选择页面关闭后的检查方式");
    const baseline = await deps.reader.capture({ url, locator }, input.tabId);
    if (baseline.kind === "no_permission") throw new Error("请先授权这个站点");
    if (baseline.kind !== "read") throw new Error("请打开原页面并重新选择要观察的元素");
    const at = deps.now();
    const task: StoredWatchTask = {
      id: deps.newId(), url, locator, condition,
      label: typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, WATCH_LABEL_MAX) : (locator.name ?? locator.css).slice(0, WATCH_LABEL_MAX),
      intervalMinutes: watchInterval(input.intervalMinutes),
      whenClosed: input.whenClosed,
      space: typeof input.space === "string" && input.space.trim() ? input.space.trim().slice(0, 100) : connection.space,
      owner: connection.owner,
      baselineText: baseline.value.text, baselineHash: baseline.value.hash, baselineTruncated: baseline.value.truncated,
      state: "ok", missingCount: 0, paused: false, lastCheckedAt: at, lastAttemptAt: at
    };
    const { ruleId } = await connection.api.register(task);
    task.ruleId = ruleId;
    await save(tasks, [...tasks, task]);
    return { ok: true, task: publicWatchTask(task) };
  }

  async function handle(message: WatchMessage): Promise<WatchResponse> {
    const connection = await deps.connection();
    const tasks = await deps.store.read();
    const current = tasks.filter((task) => belongsToWatchConnection(task, connection));
    if (message.type === "omem-watch:sync") {
      await sync(tasks, connection);
      deps.broadcast();
      return { ok: true, synced: true };
    }
    if (message.type === "omem-watch:list") {
      const others = connection.api ? await readElsewhere(connection, current) : [];
      if (message.tabId === undefined) return { ok: true, tasks: current.map(publicWatchTask), elsewhere: others };
      const url = watchUrl(await deps.reader.tabUrl(message.tabId));
      const here = (task: { url: string }) => watchUrl(task.url) === url;
      return { ok: true, tasks: current.filter(here).map(publicWatchTask), elsewhere: others.filter(here) };
    }
    if (message.type === "omem-watch:adopt") {
      const url = await deps.reader.tabUrl(message.tabId);
      return { ok: true, task: await adopt(message.id, { id: message.tabId, url: url ?? "" }, tasks, connection) };
    }
    if (message.type === "omem-watch:create") return create(message.input, tasks, connection);
    const task = current.find((item) => item.id === message.id);
    if (!task) throw new Error("这个观察任务已经不在了");
    if (message.type === "omem-watch:highlight") {
      if (!(await deps.reader.highlight(task, message.tabId))) throw new Error("在这个页面上找不到要观察的元素");
      return { ok: true, highlighted: true };
    }
    if (message.type === "omem-watch:check") {
      if (task.state === "invalid") return { ok: true, task: publicWatchTask(task), outcome: "invalid" };
      const [result] = await runBatch(tasks, [{ task, check: true }], connection);
      return { ok: true, ...result };
    }

    if (!connection.api) throw new Error(DISCONNECTED);
    if (message.type === "omem-watch:delete") {
      await connection.api.remove(task.id);
      await save(tasks, tasks.filter((item) => item !== task));
      return { ok: true, id: task.id };
    }
    const patch = validatedPatch(message.type === "omem-watch:pause" ? { paused: message.paused } : message.type === "omem-watch:update" ? message.patch : undefined);
    await connection.api.update(task.id, patch);
    const updated = { ...task, ...patch };
    await save(tasks, tasks.map((item) => item === task ? updated : item));
    return { ok: true, task: publicWatchTask(updated) };
  }

  function handleMessage(message: WatchMessage): Promise<WatchResponse> {
    return enqueue(() => handle(message)).catch((error: unknown) => ({
      ok: false, error: error instanceof Error ? error.message : String(error)
    }));
  }

  /** 「观察这里」打开表单前的检查：按“没连 → 满了 → 没授权 → 定位不唯一”的顺序只报第一个，免得一次说一串。 */
  async function prepare(message: Extract<WatchPageMessage, { type: "omem-watch:prepare" }>, tab: { id: number; url: string }): Promise<WatchPrepare> {
    const connection = await deps.connection();
    const tasks = await deps.store.read();
    const result: WatchPrepare = { count: tasks.length, max: WATCH_MAX_TASKS };
    if (!connection.api || !connection.owner) return { ...result, blocked: "offline" };
    if (tasks.length >= WATCH_MAX_TASKS) return { ...result, blocked: "full" };
    const url = watchAddress(tab.url);
    const locator = locatorFromElement(message.element);
    if (!url || !locator) return { ...result, blocked: "unstable" };
    const read = await deps.reader.capture({ url, locator }, tab.id);
    if (read.kind === "no_permission") return { ...result, blocked: "no_permission" };
    if (read.kind !== "read") return { ...result, blocked: "unstable" };
    const weak = watchWeakness(Math.max(0, Math.floor(Number(message.rawLength) || 0)), read.value.text);
    return { ...result, preview: read.value.text.slice(0, 120), ...(weak ? { weak } : {}) };
  }

  /** 重新选一块：只认原页面（规范化地址相同），换定位、重读基线，重新登记（同一 id 是更新，规则不变），状态回到正常并补报一次。 */
  async function relocate(id: string, element: WatchCreateInput["element"], tab: { id: number; url: string }): Promise<WatchTask> {
    const connection = await deps.connection();
    const tasks = await deps.store.read();
    const task = tasks.find((item) => item.id === id && belongsToWatchConnection(item, connection));
    const locator = locatorFromElement(element);
    // 别处建的、还没接手的：重新选的这一块就是接手时用的定位
    if (!task && locator) return adopt(id, tab, tasks, connection, locator);
    if (!task) throw new Error("这个观察任务已经不在了");
    if (!connection.api) throw new Error(DISCONNECTED);
    if (watchUrl(tab.url) !== watchUrl(task.url)) throw new Error("这是另一个页面：请在原来观察的页面上重新选");
    if (!locator) throw new Error("请在网页上重新选择要观察的元素");
    const read = await deps.reader.capture({ url: task.url, locator }, tab.id);
    if (read.kind === "no_permission") throw new Error("请先授权这个站点");
    if (read.kind !== "read") throw new Error("换一个更具体的元素：这一块在页面上找不到唯一的位置");
    const at = deps.now();
    const moved: StoredWatchTask = {
      ...task, locator,
      baselineText: read.value.text, baselineHash: read.value.hash, baselineTruncated: read.value.truncated,
      state: "ok", stateReason: undefined, missingCount: 0, lastCheckedAt: at, lastAttemptAt: at,
      pendingCheck: { at, state: "ok" }
    };
    await connection.api.register(moved);
    const reported = await reportWatch(moved, connection.api);
    await save(tasks, tasks.map((item) => item === task ? reported : item));
    return publicWatchTask(reported);
  }

  async function handlePage(message: WatchPageMessage, tab: chrome.tabs.Tab & { id: number }): Promise<WatchPageResponse> {
    const url = tab.url ?? "";
    if (message.type === "omem-watch:prepare") return { ok: true, prepare: await prepare(message, { id: tab.id, url }) };
    if (message.type === "omem-watch:create-here") {
      const connection = await deps.connection();
      const response = await create({ ...message.input, url, tabId: tab.id }, await deps.store.read(), connection);
      return "task" in response ? { ok: true, task: response.task } : { ok: false, error: "没能建好这个观察任务" };
    }
    if (message.type === "omem-watch:relocate") return { ok: true, task: await relocate(message.id, message.element, { id: tab.id, url }) };
    return { ok: false, error: "未知的观察消息" };
  }

  /** 页面里的「选择」发来的：读写任务的进同一个队列；打开侧边栏、管理页在消息处理里同步发起（尽量保住手势）。 */
  function handlePageMessage(message: WatchPageMessage, tab: chrome.tabs.Tab & { id: number }): Promise<WatchPageResponse> {
    return enqueue(() => handlePage(message, tab)).catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      // 建的时候才发现的几种，也带上原因，页面按原因给出路
      const blocked = text.startsWith("请先连接") ? "offline" : text.startsWith("请先授权") ? "no_permission" : text.includes("最多观察") ? "full"
        : text.startsWith("请打开原页面") || text.startsWith("请在网页上") || text.startsWith("换一个") ? "unstable" : undefined;
      return { ok: false, error: text, ...(blocked ? { blocked } : {}) } as WatchPageResponse;
    });
  }

  /** MV3 的唤醒事件必须在脚本顶层同步注册，闹钟不存在时才建。 */
  function install(): void {
    const ignore = () => undefined;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === WATCH_ALARM) void tick().catch(ignore);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (ACTIVE_CONNECTION_STORAGE_KEY in changes || CONNECTIONS_STORAGE_KEY in changes)) {
        void refresh().catch(ignore);
      }
    });
    chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
      if (!isWatchMessage(message) || sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("")) || sender.tab?.incognito) return;
      void handleMessage(message).then(sendResponse);
      return true;
    });
    // 页面里的「选择」（内容脚本）：sender.tab 是网页，地址和标签页都从这里取
    chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
      const tab = sender.tab;
      if (!isWatchPageMessage(message) || sender.id !== chrome.runtime.id || typeof tab?.id !== "number" || tab.incognito) return;
      if (sender.url?.startsWith(chrome.runtime.getURL(""))) return;
      if (message.type === "omem-watch:open-admin") {
        void chrome.runtime.openOptionsPage().then(() => sendResponse({ ok: true, opened: true }), () => sendResponse({ ok: true, opened: false }));
        return true;
      }
      if (message.type === "omem-watch:open-side") {
        const windowId = tab.windowId;
        let grantOrigin: string | undefined;
        try {
          grantOrigin = message.grant && tab.url ? originPattern(tab.url) : undefined;
        } catch {
          grantOrigin = undefined;
        }
        // 先同步发起打开（要在手势里），再写要处理的请求；侧边栏读得晚也会从 onChanged 收到
        const opening = openSidepanel(windowId, "watch");
        const request: WatchSideRequest = { at: Date.now(), windowId, ...(message.focus ? { focus: message.focus } : {}), ...(grantOrigin ? { grantOrigin } : {}) };
        if (request.focus || request.grantOrigin) void chrome.storage.session.set({ [WATCH_REQUEST_KEY]: request }).catch(() => undefined);
        void opening.then(() => sendResponse({ ok: true, opened: true }), () => sendResponse({ ok: true, opened: false }));
        return true;
      }
      void handlePageMessage(message, tab as chrome.tabs.Tab & { id: number }).then(sendResponse);
      return true;
    });
    void (async () => {
      if (!(await chrome.alarms.get(WATCH_ALARM))) await chrome.alarms.create(WATCH_ALARM, { periodInMinutes: 1 });
    })().catch(ignore);
    void refresh().catch(ignore);
  }

  return { install, tick, refresh, handleMessage, handlePageMessage };
}

function chromeDeps(): WatchServiceDeps {
  return {
    store: watchTaskStore(chrome.storage.local),
    elsewhere: elsewhereWatchStore(chrome.storage.session),
    reader: createWatchPageReader(),
    connection: activeWatchConnection,
    now: () => Date.now(),
    newId: newWatchId,
    broadcast: () => { void chrome.runtime.sendMessage({ type: WATCH_CHANGED }).catch(() => undefined); }
  };
}

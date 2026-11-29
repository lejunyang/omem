import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY } from "../shared/connections.ts";
import { isWatchMessage, WATCH_CHANGED, type WatchCreateInput, type WatchMessage, type WatchOutcome, type WatchResponse } from "../shared/watch-messages.ts";
import {
  locatorFromElement, publicWatchTask, WATCH_CONDITION_MAX, WATCH_LABEL_MAX, WATCH_MAX_TASKS, watchAddress, watchInterval, watchTaskStore, watchUrl,
  type StoredWatchTask, type WatchPatch
} from "../shared/watch-task.ts";
import { observeWatch, reportWatch, selectWatchBatch, watchOffline, watchOnline, type WatchTicket } from "./watch-checks.ts";
import { activeWatchConnection, belongsToWatchConnection, newWatchId, reconcileWatches, type WatchConnection } from "./watch-omem.ts";
import { createWatchPageReader } from "./watch-page.ts";

export const WATCH_ALARM = "omem.watch.minute";
const DISCONNECTED = "请先连接 omem，再管理盯住任务";

export interface WatchServiceDeps {
  store: ReturnType<typeof watchTaskStore>;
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

  /** 连接失败时保留原件和待发正文，由闹钟重试对账。GET 成功后才根据缺席项判断删除。 */
  async function sync(tasks: StoredWatchTask[], connection: WatchConnection): Promise<StoredWatchTask[]> {
    let next = tasks;
    try {
      next = await reconcileWatches(tasks, connection);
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
      const read = await deps.reader.read(task).catch(() => ({ kind: "missing", reason: "Chrome 没能读取要盯的页面" } as const));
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

  async function create(input: WatchCreateInput, tasks: StoredWatchTask[], connection: WatchConnection): Promise<WatchResponse> {
    if (!connection.api || !connection.owner) throw new Error("请先连接 omem，再盯住这里");
    if (tasks.length >= WATCH_MAX_TASKS) throw new Error("这个浏览器最多盯住 20 块内容");
    const url = watchAddress(typeof input?.url === "string" ? input.url : undefined);
    const locator = locatorFromElement(input?.element);
    const condition = typeof input?.condition === "string" ? input.condition.trim().slice(0, WATCH_CONDITION_MAX) : "";
    if (!url || !locator) throw new Error("请在网页上重新选择要盯的元素");
    if (!condition) throw new Error("请写一句什么变化值得提醒");
    if (input.whenClosed !== "skip" && input.whenClosed !== "open_background") throw new Error("请选择页面关闭后的检查方式");
    const baseline = await deps.reader.capture({ url, locator }, input.tabId);
    if (baseline.kind === "no_permission") throw new Error("请先授权这个站点");
    if (baseline.kind !== "read") throw new Error("请打开原页面并重新选择要盯的元素");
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
    if (message.type === "omem-watch:list") {
      if (message.tabId === undefined) return { ok: true, tasks: current.map(publicWatchTask) };
      const url = watchUrl(await deps.reader.tabUrl(message.tabId));
      return { ok: true, tasks: current.filter((task) => watchUrl(task.url) === url).map(publicWatchTask) };
    }
    if (message.type === "omem-watch:create") return create(message.input, tasks, connection);
    const task = current.find((item) => item.id === message.id);
    if (!task) throw new Error("这个盯住任务已经不在了");
    if (message.type === "omem-watch:highlight") {
      if (!(await deps.reader.highlight(task, message.tabId))) throw new Error("在这个页面上找不到要盯的元素");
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
    void (async () => {
      if (!(await chrome.alarms.get(WATCH_ALARM))) await chrome.alarms.create(WATCH_ALARM, { periodInMinutes: 1 });
    })().catch(ignore);
    void refresh().catch(ignore);
  }

  return { install, tick, refresh, handleMessage };
}

function chromeDeps(): WatchServiceDeps {
  return {
    store: watchTaskStore(chrome.storage.local),
    reader: createWatchPageReader(),
    connection: activeWatchConnection,
    now: () => Date.now(),
    newId: newWatchId,
    broadcast: () => { void chrome.runtime.sendMessage({ type: WATCH_CHANGED }).catch(() => undefined); }
  };
}

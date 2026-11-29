import type { ElementContext } from "./element-context.ts";
import { getStorageItems, setStorageItems, type RuntimeLike, type StorageAreaLike } from "./extension-storage.ts";
import { PAGE_CONTEXT_URL_MAX, pageContextUrl } from "./page-context.ts";
import { redactUrl } from "./recording.ts";
import { normalizeStoredList } from "./stored-list.ts";
import { clipWatchText } from "./watch-text.ts";

export const WATCH_TASKS_KEY = "omem.watch.tasks";
export const WATCH_MAX_TASKS = 20;
export const WATCH_MIN_INTERVAL = 5;
export const WATCH_MAX_INTERVAL = 1440;
export const WATCH_LABEL_MAX = 160;
export const WATCH_CONDITION_MAX = 500;
export const WATCH_DEFAULT_INTERVAL = 20;
export const WATCH_MISSING_LIMIT = 3;

export interface WatchLocator { css: string; role?: string; name?: string; heading?: string }
export type WatchWhenClosed = "open_background" | "skip";
export type WatchCheckState = "ok" | "missing" | "invalid";
export type WatchState = WatchCheckState | "no_permission" | "offline";

export interface WatchChange {
  at: number;
  url: string;
  oldText: string;
  newText: string;
}

export interface WatchTask {
  id: string;
  url: string;
  label: string;
  locator: WatchLocator;
  condition: string;
  intervalMinutes: number;
  whenClosed: WatchWhenClosed;
  baselineText: string;
  baselineHash: string;
  baselineTruncated: boolean;
  state: WatchState;
  stateReason?: string;
  missingCount: number;
  ruleId?: string;
  ruleStopped?: boolean;
  space?: string;
  lastCheckedAt?: number;
  lastChangedAt?: number;
  lastChange?: WatchChange;
  paused: boolean;
}

export type WatchPatch = Partial<Pick<WatchTask, "label" | "condition" | "intervalMinutes" | "whenClosed" | "paused">>;
export interface WatchCheck { at: number; state: WatchCheckState }

/** 只有后台需要连接归属和上报进度，发给界面的任务形状见 WatchTask。 */
export interface StoredWatchTask extends WatchTask {
  owner?: string;
  lastAttemptAt?: number;
  reportedCheck?: WatchCheck;
  pendingCheck?: WatchCheck;
  pendingChange?: WatchChange;
}

const record = (raw: unknown) => raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
const time = (raw: unknown) => typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
const optionalText = (raw: unknown, max: number) => typeof raw === "string" ? raw.trim().slice(0, max) || undefined : undefined;

export function isWatchCheckState(raw: unknown): raw is WatchCheckState {
  return raw === "ok" || raw === "missing" || raw === "invalid";
}

export function watchUrl(raw: string | undefined): string | undefined {
  const url = pageContextUrl(raw);
  return url && url.length <= PAGE_CONTEXT_URL_MAX ? url : undefined;
}

/** 比对键会剪掉末尾斜杠；后台导航保留原路径和路由的斜杠，以免打开另一页。 */
export function watchAddress(raw: string | undefined): string | undefined {
  const key = watchUrl(raw);
  if (!raw || !key) return;
  const url = new URL(redactUrl(raw));
  url.search = new URL(key).search;
  return url.href.length <= PAGE_CONTEXT_URL_MAX ? url.href : undefined;
}

export function watchInterval(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(WATCH_MAX_INTERVAL, Math.max(WATCH_MIN_INTERVAL, Math.round(value))) : WATCH_DEFAULT_INTERVAL;
}

export function normalizeWatchLocator(raw: unknown): WatchLocator | undefined {
  const value = record(raw);
  if (!value || typeof value.css !== "string") return;
  const css = value.css.trim();
  if (!css || css.length > 2000) return;
  return { css, role: optionalText(value.role, 300), name: optionalText(value.name, 300), heading: optionalText(value.heading, 300) };
}

/** 「选择」的快照只取定位锚点，初始基线仍须从页面读取完整文字。 */
export function locatorFromElement(context: Pick<ElementContext, "path" | "attributes" | "name" | "heading">): WatchLocator | undefined {
  return normalizeWatchLocator({ css: context?.path, role: context?.attributes?.role, name: context?.name, heading: context?.heading });
}

function normalizeCheck(raw: unknown): WatchCheck | undefined {
  const value = record(raw);
  const at = time(value?.at);
  if (at !== undefined && isWatchCheckState(value?.state)) return { at, state: value.state };
}

function normalizeChange(raw: unknown): WatchChange | undefined {
  const value = record(raw);
  const url = typeof value?.url === "string" ? watchAddress(value.url) : undefined;
  const at = time(value?.at);
  if (url && at !== undefined && typeof value?.oldText === "string" && typeof value.newText === "string") {
    return { at, url, oldText: clipWatchText(value.oldText), newText: clipWatchText(value.newText) };
  }
}

/** 旧方案中的任务缺状态和计数，读取时补齐；第一个成功检查可重建缺失的哈希。 */
export function normalizeWatchTask(raw: unknown): StoredWatchTask | undefined {
  const value = record(raw);
  if (!value) return;
  const id = optionalText(value.id, 100);
  const url = typeof value.url === "string" ? watchAddress(value.url) : undefined;
  const locator = normalizeWatchLocator(value.locator);
  const condition = optionalText(value.condition, WATCH_CONDITION_MAX);
  if (!id || !url || !locator || !condition || typeof value.baselineText !== "string") return;
  const state = value.state;
  const baselineText = clipWatchText(value.baselineText);
  return {
    id, url, locator, condition,
    label: optionalText(value.label, WATCH_LABEL_MAX) ?? (locator.name ?? locator.css).slice(0, WATCH_LABEL_MAX),
    intervalMinutes: watchInterval(value.intervalMinutes),
    whenClosed: value.whenClosed === "open_background" ? "open_background" : "skip",
    baselineText,
    baselineHash: typeof value.baselineHash === "string" && /^[a-f0-9]{32}$/.test(value.baselineHash) ? value.baselineHash : "",
    baselineTruncated: value.baselineTruncated === true || value.baselineText.length > baselineText.length,
    state: isWatchCheckState(state) || state === "no_permission" || state === "offline" ? state : "ok",
    stateReason: optionalText(value.stateReason, 300),
    missingCount: Math.min(WATCH_MISSING_LIMIT, Math.floor(time(value.missingCount) ?? 0)),
    paused: value.paused === true,
    ruleId: optionalText(value.ruleId, 100),
    ruleStopped: value.ruleStopped === true || undefined,
    space: optionalText(value.space, 100),
    owner: optionalText(value.owner, 1000),
    lastAttemptAt: time(value.lastAttemptAt),
    lastCheckedAt: time(value.lastCheckedAt),
    lastChangedAt: time(value.lastChangedAt),
    lastChange: normalizeChange(value.lastChange),
    reportedCheck: normalizeCheck(value.reportedCheck),
    pendingCheck: normalizeCheck(value.pendingCheck),
    pendingChange: normalizeChange(value.pendingChange)
  };
}

export function normalizeWatchTasks(raw: unknown): StoredWatchTask[] {
  const tasks: StoredWatchTask[] = [];
  for (const entry of normalizeStoredList(raw)) {
    const task = normalizeWatchTask(entry);
    if (task && !tasks.some((other) => other.id === task.id && other.owner === task.owner)) tasks.push(task);
    if (tasks.length === WATCH_MAX_TASKS) break;
  }
  return tasks;
}

export function watchTaskStore(area: StorageAreaLike, runtime: RuntimeLike = chrome.runtime) {
  return {
    /** 读空 key 只返回空列表，由显式变更决定是否写入。 */
    async read(): Promise<StoredWatchTask[]> {
      return normalizeWatchTasks((await getStorageItems(area, WATCH_TASKS_KEY, runtime))[WATCH_TASKS_KEY]);
    },
    async write(tasks: StoredWatchTask[]): Promise<void> {
      await setStorageItems(area, { [WATCH_TASKS_KEY]: tasks }, runtime);
    }
  };
}

export function publicWatchTask(task: StoredWatchTask): WatchTask {
  const { owner, lastAttemptAt, reportedCheck, pendingCheck, pendingChange, ...visible } = task;
  return visible;
}

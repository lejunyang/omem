import type { ElementContext } from "../pick/element-context.ts";
import { normalizeWatchLocator, watchAddress, type ElsewhereWatch, type WatchLocator, type WatchPatch, type WatchTask, type WatchWhenClosed } from "./watch-task.ts";

export interface WatchCreateInput {
  url: string;
  tabId?: number;
  element: Pick<ElementContext, "path" | "attributes" | "name" | "heading">;
  label?: string;
  condition: string;
  intervalMinutes?: number;
  whenClosed: WatchWhenClosed;
  space?: string;
}

export type WatchMessage =
  | { type: "omem-watch:list"; tabId?: number }
  | { type: "omem-watch:create"; input: WatchCreateInput }
  | { type: "omem-watch:update"; id: string; patch: WatchPatch }
  | { type: "omem-watch:pause"; id: string; paused: boolean }
  | { type: "omem-watch:delete" | "omem-watch:check"; id: string }
  | { type: "omem-watch:highlight"; id: string; tabId?: number }
  /** 也在这台浏览器上观察一个别处建的任务：在 tabId（已打开那一页）上按 omem 登记的定位读基线，接成本地任务 */
  | { type: "omem-watch:adopt"; id: string; tabId: number }
  /** omem 发来 browser-watch 的变化事件（处理结果出来了）：重新对账，读回 lastResult。侧边栏的事件订阅转来的 */
  | { type: "omem-watch:sync" };

export type WatchOutcome = "checked" | "skipped" | "no_permission" | "deferred" | "invalid";
export type WatchResponse =
  /** elsewhere：omem 上有、这台浏览器没有的（只读）；带 tabId 时只给这个地址上的 */
  | { ok: true; tasks: WatchTask[]; elsewhere?: ElsewhereWatch[] }
  | { ok: true; task: WatchTask; outcome?: WatchOutcome }
  | { ok: true; id: string }
  | { ok: true; highlighted: true }
  | { ok: true; synced: true }
  | { ok: false; error: string };

export const WATCH_CHANGED = "omem-watch:changed";
/** 收到后按当前筛选重新 list，避免把正文广播给其他扩展页面。 */
export interface WatchChanged { type: typeof WATCH_CHANGED }

// ---------- 页面里的「选择」发来的（内容脚本，不是扩展页面） ----------
// 后台按 sender.tab 取地址和标签页，不信消息里带的地址；只认扩展自己的内容脚本，无痕窗口不认。

/** 「观察这里」表单打开前问一次：能不能建、文字够不够。element 同 create 的定位锚点，rawLength 是元素归一化前的字数。 */
export interface WatchPrepareMessage {
  type: "omem-watch:prepare";
  element: WatchCreateInput["element"];
  rawLength: number;
}
/** 建不了的原因：没连 omem、站点没授权、已经 20 个、定位不到唯一的元素 */
export type WatchBlocked = "offline" | "no_permission" | "full" | "unstable";
/** 能建但值得提醒：归一化以后字太少；原文有字、去掉时间以后几乎没了 */
export type WatchWeak = "short" | "time";
export interface WatchPrepare {
  blocked?: WatchBlocked;
  weak?: WatchWeak;
  /** 后台读到的归一化文字的前 120 个字（给表单看观察的是什么） */
  preview?: string;
  count: number;
  max: number;
}

export type WatchPageMessage =
  | WatchPrepareMessage
  | { type: "omem-watch:create-here"; input: Omit<WatchCreateInput, "url" | "tabId"> }
  /** 失效以后「重新选一块」：用新选的元素替换定位、重读基线，恢复检查 */
  | { type: "omem-watch:relocate"; id: string; element: WatchCreateInput["element"] }
  /** 打开侧边栏的「观察」页：focus 定位到一条；grant 请侧边栏授权这个站点（页面里调不了 permissions.request） */
  | { type: "omem-watch:open-side"; focus?: string; grant?: boolean }
  | { type: "omem-watch:open-admin" };

export type WatchPageResponse =
  | { ok: true; prepare: WatchPrepare }
  | { ok: true; task: WatchTask }
  | { ok: true; opened: boolean }
  | { ok: false; error: string; blocked?: WatchBlocked };

export function isWatchPageMessage(message: unknown): message is WatchPageMessage {
  const type = (message as { type?: unknown } | null)?.type;
  return type === "omem-watch:prepare" || type === "omem-watch:create-here" || type === "omem-watch:relocate" ||
    type === "omem-watch:open-side" || type === "omem-watch:open-admin";
}

/**
 * 侧边栏「观察」页要处理的一次请求（chrome.storage.session）：页面上点了标记的胶囊（focus）、
 * 「观察这里」时站点没授权（grantOrigin）。和 omem.sidepanel.pendingView 一样带写入时间，15 秒内有效。
 */
export const WATCH_REQUEST_KEY = "omem.watch.request";
export const WATCH_REQUEST_TTL_MS = 15_000;
export interface WatchSideRequest {
  focus?: string;
  grantOrigin?: string;
  windowId?: number;
  at: number;
}

/** 读出这次请求：过期、不是给这个窗口的、形状不对的都不算。 */
export function normalizeWatchRequest(value: unknown, windowId: number | undefined, now: number): WatchSideRequest | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.at !== "number" || Math.abs(now - raw.at) > WATCH_REQUEST_TTL_MS) return null;
  if (typeof raw.windowId === "number" && typeof windowId === "number" && raw.windowId !== windowId) return null;
  const focus = typeof raw.focus === "string" && raw.focus ? raw.focus.slice(0, 100) : undefined;
  const grantOrigin = typeof raw.grantOrigin === "string" && /^https?:\/\/[^/]+\/\*$/.test(raw.grantOrigin) ? raw.grantOrigin : undefined;
  if (!focus && !grantOrigin) return null;
  return { focus, grantOrigin, windowId: typeof raw.windowId === "number" ? raw.windowId : undefined, at: raw.at };
}

/**
 * 按定位在页面上标出一块（滚过去、闪一下虚线框），不经过本地任务：给“别的浏览器建的任务”和「这一页」列出的观察项用。
 * 定位和地址来自 omem，当成不可信的数据：后台只认扩展自己的页面发来的、形状对的（normalizeWatchLocate），
 * 只在地址相同、有站点权限的标签页上用安全的查找函数找元素，找到了只做高亮，不做别的动作。
 */
export interface WatchLocateMessage {
  type: "omem-watch:locate";
  tabId: number;
  url: string;
  locator: WatchLocator;
}
export type WatchLocateResponse = { ok: true; highlighted: true } | { ok: false; error: string };
/** 找不到这一块时的说法（侧边栏原样显示） */
export const WATCH_LOCATE_MISSING = "这一页上找不到这一块";

export function isWatchLocateMessage(message: unknown): boolean {
  return (message as { type?: unknown } | null)?.type === "omem-watch:locate";
}

/** 校验并限长一次「标出来」：标签页 id 是非负整数，地址是 http(s)，定位按登记的上限（css 2000，其余 300） */
export function normalizeWatchLocate(raw: unknown): WatchLocateMessage | null {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!value || value.type !== "omem-watch:locate" || !Number.isInteger(value.tabId) || (value.tabId as number) < 0) return null;
  const url = typeof value.url === "string" && value.url.length <= 4096 ? watchAddress(value.url) : undefined;
  const locator = normalizeWatchLocator(value.locator);
  return url && locator ? { type: "omem-watch:locate", tabId: value.tabId as number, url, locator } : null;
}

/** 侧边栏开着时连这个口子（带窗口），后台在这个窗口当前的网页上画观察的标记；断开就撤。 */
export const WATCH_MARKS_PORT = "omem-watch:marks";
export interface WatchMarksHello { type: "omem-watch:marks-window"; windowId: number }

export function isWatchMessage(message: unknown): message is WatchMessage {
  const type = (message as { type?: unknown } | null)?.type;
  return type === "omem-watch:list" || type === "omem-watch:create" || type === "omem-watch:update" ||
    type === "omem-watch:pause" || type === "omem-watch:delete" || type === "omem-watch:check" ||
    type === "omem-watch:highlight" || type === "omem-watch:adopt" || type === "omem-watch:sync";
}

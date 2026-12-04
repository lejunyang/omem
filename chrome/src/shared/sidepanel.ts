import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike, type StorageItems } from "./extension-storage";

// omem 的侧边栏：打开它是一个通用动作（popup 按钮、快捷键、页面里的工具条都能打开），不属于哪一页。
// 这里只放消息、storage 键和纯函数；页面清单在 sidepanel/pages.ts，侧边栏自己决定认不认得某个页面 id。

/** 打开侧边栏，可带 view 指定打开后显示哪一页（页面 id，见 sidepanel/pages.ts）。 */
export const SIDEPANEL_OPEN_MESSAGE = "omem-side:open";
/** 快捷键命令（manifest 的 commands），默认 Alt+Shift+S。 */
export const SIDEPANEL_OPEN_COMMAND = "open-sidepanel";

/** 上次停在哪一页：chrome.storage.local，下次打开侧边栏时接着显示。 */
export const SIDEPANEL_VIEW_STORAGE_KEY = "omem.sidepanel.view";
/**
 * 要求打开后显示的那一页：chrome.storage.session。
 * 为什么不直接发消息：侧边栏刚被打开时页面还没加载完，收不到消息；记在 session 里，侧边栏加载时读一次，
 * 已经开着的侧边栏则从 storage.onChanged 收到。session 随浏览器关闭清掉，不会留到下次。
 */
export const SIDEPANEL_PENDING_VIEW_KEY = "omem.sidepanel.pendingView";
/** 要求的那一页只在这么久内有效：侧边栏没打开成功时，不让它在之后某次打开时突然生效。 */
export const PENDING_VIEW_TTL_MS = 15_000;

export interface SidepanelOpenMessage {
  type: typeof SIDEPANEL_OPEN_MESSAGE;
  view?: string;
  /** 后台提案只通知已经开着的侧边栏换页，不调用需要用户手势的 open。 */
  onlyIfOpen?: boolean;
  /** 不带时用发消息的标签页所在的窗口 */
  windowId?: number;
}

export interface PendingView {
  view: string;
  /** 只给这个窗口的侧边栏；多个窗口都开着侧边栏时，别的窗口不跟着跳 */
  windowId?: number;
  /** 写入时间：每次都不同，连续两次要同一页也能触发 onChanged */
  at: number;
}

export function isSidepanelMessage(message: unknown): message is SidepanelOpenMessage {
  return (message as { type?: unknown } | null)?.type === SIDEPANEL_OPEN_MESSAGE;
}

/** 页面 id 只认侧边栏注册过的；旧版本存下的、拼错的、数字键对象一类都当作没有。 */
export function normalizeSidepanelView(value: unknown, known: readonly string[]): string | null {
  return typeof value === "string" && known.includes(value) ? value : null;
}

/** 读出要求显示的那一页：过期、不是给这个窗口的、页面不认识的都不算。 */
export function normalizePendingView(value: unknown, known: readonly string[], windowId: number | undefined, now: number): string | null {
  if (!value || typeof value !== "object") return null;
  const pending = value as Partial<PendingView>;
  if (typeof pending.at !== "number" || now - pending.at > PENDING_VIEW_TTL_MS || pending.at - now > PENDING_VIEW_TTL_MS) return null;
  if (typeof pending.windowId === "number" && typeof windowId === "number" && pending.windowId !== windowId) return null;
  return normalizeSidepanelView(pending.view, known);
}

/** 读上次停的那一页；没存过或存的页面已经不在了返回 null（调用方用默认页，不回写）。 */
export async function loadSidepanelView(area: StorageAreaLike, known: readonly string[], runtime?: RuntimeLike): Promise<string | null> {
  const stored: StorageItems = await getStorageItems(area, [SIDEPANEL_VIEW_STORAGE_KEY], runtime).catch(() => ({}));
  return normalizeSidepanelView(stored[SIDEPANEL_VIEW_STORAGE_KEY], known);
}

export function saveSidepanelView(area: StorageAreaLike, view: string, runtime?: RuntimeLike): Promise<void> {
  return setStorageItems(area, { [SIDEPANEL_VIEW_STORAGE_KEY]: view }, runtime);
}

export async function loadPendingView(area: StorageAreaLike, known: readonly string[], windowId: number | undefined, now: number, runtime?: RuntimeLike): Promise<string | null> {
  const stored: StorageItems = await getStorageItems(area, [SIDEPANEL_PENDING_VIEW_KEY], runtime).catch(() => ({}));
  return normalizePendingView(stored[SIDEPANEL_PENDING_VIEW_KEY], known, windowId, now);
}

export function savePendingView(area: StorageAreaLike, pending: PendingView, runtime?: RuntimeLike): Promise<void> {
  return setStorageItems(area, { [SIDEPANEL_PENDING_VIEW_KEY]: pending }, runtime);
}

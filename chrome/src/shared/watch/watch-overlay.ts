import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "../extension-storage";

// 页面上观察的标记（被观察的那一块画虚线框加小胶囊，后台 background/watch/watch-marks.ts 画）什么时候显示：
// 默认只在侧边栏开着时（设计说明 docs/changes/surfaces/design.md 第 10 节已定）；管理页「这一页、诊断和观察」
// 可以改成侧边栏关着也显示。存在 omem.watch.overlay。

export const WATCH_OVERLAY_STORAGE_KEY = "omem.watch.overlay";

export interface WatchOverlaySettings {
  /** 侧边栏关着时也显示 */
  always: boolean;
}

export const DEFAULT_WATCH_OVERLAY: WatchOverlaySettings = { always: false };

/** 缺的项、类型不对的用默认值；也认一个布尔（手写的简写）。数字键对象、数组按没存过处理。 */
export function normalizeWatchOverlay(value: unknown): WatchOverlaySettings {
  if (typeof value === "boolean") return { always: value };
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return { always: typeof raw.always === "boolean" ? raw.always : DEFAULT_WATCH_OVERLAY.always };
}

/** 读设置；没存过返回默认值，不回写。 */
export async function loadWatchOverlay(area: StorageAreaLike, runtime?: RuntimeLike): Promise<WatchOverlaySettings> {
  const items = await getStorageItems(area, [WATCH_OVERLAY_STORAGE_KEY], runtime);
  return normalizeWatchOverlay(items[WATCH_OVERLAY_STORAGE_KEY]);
}

export function saveWatchOverlay(area: StorageAreaLike, settings: WatchOverlaySettings, runtime?: RuntimeLike): Promise<void> {
  return setStorageItems(area, { [WATCH_OVERLAY_STORAGE_KEY]: normalizeWatchOverlay({ ...settings }) }, runtime);
}

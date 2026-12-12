import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "../extension-storage";

// 录制时页面上的两样东西（设计说明 docs/changes/surfaces/design.md 第 5、11 节）：右下角的控制条（计时、步数、加标记、停止）
// 和视口四周很细的一圈红框。本人录的时候眼睛在页面上，不用回侧边栏也知道在录、能停。
// 两样都可以在管理页「其他」里关掉，存在 omem.record.overlay；录制脚本（inject/recorder.ts）读不到 storage.local，
// 由后台随页面状态（RecordPageState.overlay）给它，改了后台重推，立刻生效。

export const RECORD_OVERLAY_STORAGE_KEY = "omem.record.overlay";

export interface RecordOverlaySettings {
  /** 右下角的控制条 */
  bar: boolean;
  /** 视口四周的红框 */
  frame: boolean;
}

export const DEFAULT_RECORD_OVERLAY: RecordOverlaySettings = { bar: true, frame: true };

/**
 * 读出来的设置：缺的项、类型不对的项用默认值。也认一个布尔（两样一起开关，手写或以后的简写），
 * 数字键对象（{ "0": … }）不是这份设置的形状，按没存过处理。
 */
export function normalizeRecordOverlay(value: unknown): RecordOverlaySettings {
  if (typeof value === "boolean") return { bar: value, frame: value };
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    bar: typeof raw.bar === "boolean" ? raw.bar : DEFAULT_RECORD_OVERLAY.bar,
    frame: typeof raw.frame === "boolean" ? raw.frame : DEFAULT_RECORD_OVERLAY.frame
  };
}

/** 读设置；没存过返回默认值，不回写。 */
export async function loadRecordOverlay(area: StorageAreaLike, runtime?: RuntimeLike): Promise<RecordOverlaySettings> {
  const items = await getStorageItems(area, [RECORD_OVERLAY_STORAGE_KEY], runtime);
  return normalizeRecordOverlay(items[RECORD_OVERLAY_STORAGE_KEY]);
}

/** 两项放在一个键里整份写，写之前过一遍 normalizer（响应式对象写进去是普通对象）。 */
export function saveRecordOverlay(area: StorageAreaLike, settings: RecordOverlaySettings, runtime?: RuntimeLike): Promise<void> {
  return setStorageItems(area, { [RECORD_OVERLAY_STORAGE_KEY]: normalizeRecordOverlay({ ...settings }) }, runtime);
}

/** 录了多久：不到一小时 `02:13`，过了一小时 `1:02:13`。侧边栏的计时和页面上的控制条共用。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

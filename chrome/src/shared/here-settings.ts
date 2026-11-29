import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "./extension-storage";
import { normalizeHostPatterns } from "./host-patterns";

// 「这一页」的三项设置（管理页「这一页和诊断」，仓库 docs/v2/browser-extension.md 第六节「什么时候查」）：
// - background：侧边栏关着也查，有内容时在工具栏图标上标个数。默认关：开了以后本人看过的页面地址都会发给 omem。
// - excluded：排除的站点（主机模式），这些站点上不查。
// - skipSearch：搜索结果页不查。默认开：搜索词常常是本人在想的事，地址里就带着，不该随手发出去。
// 后台 background/context-service.ts 读这份设置；改了立刻生效（storage.onChanged）。

export const HERE_SETTINGS_STORAGE_KEY = "omem.here.settings";

export interface HereSettings {
  background: boolean;
  excluded: string[];
  skipSearch: boolean;
}

export const DEFAULT_HERE_SETTINGS: HereSettings = { background: false, excluded: [], skipSearch: true };

/** 读出来的设置：缺的项用默认值，类型不对的项也用默认值；名单认数字键对象。 */
export function normalizeHereSettings(value: unknown): HereSettings {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    background: typeof raw.background === "boolean" ? raw.background : DEFAULT_HERE_SETTINGS.background,
    excluded: normalizeHostPatterns(raw.excluded),
    skipSearch: typeof raw.skipSearch === "boolean" ? raw.skipSearch : DEFAULT_HERE_SETTINGS.skipSearch
  };
}

/** 读设置；没存过返回默认值，不回写。 */
export async function loadHereSettings(area: StorageAreaLike, runtime?: RuntimeLike): Promise<HereSettings> {
  const items = await getStorageItems(area, [HERE_SETTINGS_STORAGE_KEY], runtime);
  return normalizeHereSettings(items[HERE_SETTINGS_STORAGE_KEY]);
}

/** 改一项也整份写（三项放在一个键里，读的一方只认整份）；写之前过一遍 normalizer，响应式数组不会变成 {"0": …}。 */
export function saveHereSettings(area: StorageAreaLike, settings: HereSettings, runtime?: RuntimeLike): Promise<void> {
  const plain = normalizeHereSettings({ ...settings, excluded: [...settings.excluded] });
  return setStorageItems(area, { [HERE_SETTINGS_STORAGE_KEY]: plain }, runtime);
}

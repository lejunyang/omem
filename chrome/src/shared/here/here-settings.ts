import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "../extension-storage";
import { checkHostPattern, normalizeHostPatterns } from "../host-patterns";

// 「这一页」的设置（管理页「这一页和诊断」，仓库 docs/v2/adapters/browser-extension.md 第六节「什么时候查」）：
// - background：侧边栏关着也查，有内容时在工具栏图标上标个数。默认关：开了以后本人看过的页面地址都会发给 omem。
// - excluded：排除的站点（主机模式），这些站点上不查；排除永远赢过下面的同意。
// - skipSearch：搜索结果页不查。默认开：搜索词常常是本人在想的事，地址里就带着，不该随手发出去。
// - allowAll / allowed：本人同意过查的站点。查询会把页面地址发给 omem，所以一个站点第一次要查之前先在侧边栏问本人
//   （Chrome 应用商店要求在扩展界面里说明并取得同意），同意过的站点不再问；allowAll 是“所有网站都可以”。
//   两项都默认空：扩展没发布过，不做旧数据兼容，升级后每个站点都会再问一次。
// 后台 background/context-service.ts 读这份设置；改了立刻生效（storage.onChanged）。

export const HERE_SETTINGS_STORAGE_KEY = "omem.here.settings";

export interface HereSettings {
  background: boolean;
  excluded: string[];
  skipSearch: boolean;
  allowAll: boolean;
  allowed: string[];
}

export const DEFAULT_HERE_SETTINGS: HereSettings = { background: false, excluded: [], skipSearch: true, allowAll: false, allowed: [] };

/** 读出来的设置：缺的项用默认值，类型不对的项也用默认值；名单认数字键对象。 */
export function normalizeHereSettings(value: unknown): HereSettings {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    background: typeof raw.background === "boolean" ? raw.background : DEFAULT_HERE_SETTINGS.background,
    excluded: normalizeHostPatterns(raw.excluded),
    skipSearch: typeof raw.skipSearch === "boolean" ? raw.skipSearch : DEFAULT_HERE_SETTINGS.skipSearch,
    allowAll: typeof raw.allowAll === "boolean" ? raw.allowAll : DEFAULT_HERE_SETTINGS.allowAll,
    allowed: normalizeHostPatterns(raw.allowed)
  };
}

/** 读设置；没存过返回默认值，不回写。 */
export async function loadHereSettings(area: StorageAreaLike, runtime?: RuntimeLike): Promise<HereSettings> {
  const items = await getStorageItems(area, [HERE_SETTINGS_STORAGE_KEY], runtime);
  return normalizeHereSettings(items[HERE_SETTINGS_STORAGE_KEY]);
}

/** 改一项也整份写（几项放在一个键里，读的一方只认整份）；写之前过一遍 normalizer，响应式数组不会变成 {"0": …}。 */
export function saveHereSettings(area: StorageAreaLike, settings: HereSettings, runtime?: RuntimeLike): Promise<void> {
  const plain = normalizeHereSettings({ ...settings, excluded: [...settings.excluded], allowed: [...settings.allowed] });
  return setStorageItems(area, { [HERE_SETTINGS_STORAGE_KEY]: plain }, runtime);
}

// ---------- 侧边栏询问上的三个动作（纯函数，单元测试在 here-settings.test.ts） ----------

/**
 * 一个页面所在站点的主机模式：主机加非默认端口（shop.example.com、127.0.0.1:5173），不带通配。
 * 只同意本人眼前这个主机：子域名各问各的，免得同意一个站点顺带放开了同域下别人的站点。非 http(s) 返回 null。
 */
export function sitePatternOf(raw: string | undefined): string | null {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const check = checkHostPattern(url.host);
  return check.ok ? check.pattern : null;
}

export type HereConsentChoice = "site" | "all" | "never";

/**
 * 侧边栏询问上点了哪个：
 * - site「这个站点可以」：主机加进 allowed；
 * - all「所有网站都可以」：allowAll 打开（allowed 名单留着，以后关掉 allowAll 时还按它来）；
 * - never「这个站点不查」：主机加进 excluded，并从 allowed 里去掉同一条（排除本来就赢，去掉是让管理页的两份名单不自相矛盾）。
 * site 不是合格的主机模式时原样返回。
 */
export function applyHereConsent(settings: HereSettings, choice: HereConsentChoice, site: string): HereSettings {
  if (choice === "all") return { ...settings, allowAll: true };
  const check = checkHostPattern(site);
  if (!check.ok) return settings;
  const pattern = check.pattern;
  if (choice === "site") return settings.allowed.includes(pattern) ? settings : { ...settings, allowed: [...settings.allowed, pattern] };
  return {
    ...settings,
    allowed: settings.allowed.filter((item) => item !== pattern),
    excluded: settings.excluded.includes(pattern) ? settings.excluded : [...settings.excluded, pattern]
  };
}

/** 读最新的设置、改、整份写回：侧边栏和管理页可能同时开着，不拿界面里手上那份旧的去覆盖。 */
export async function recordHereConsent(area: StorageAreaLike, choice: HereConsentChoice, site: string, runtime?: RuntimeLike): Promise<HereSettings> {
  const next = applyHereConsent(await loadHereSettings(area, runtime), choice, site);
  await saveHereSettings(area, next, runtime);
  return next;
}

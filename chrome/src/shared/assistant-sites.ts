import { getStorageItems, type RuntimeLike, setStorageItems, type StorageAreaLike } from "./extension-storage";
import { checkHostPattern, type HostPatternCheck, normalizeHostPatterns } from "./host-patterns";

// 管理页「允许助手使用的站点」（仓库 docs/v2/browser-extension.md 第四节「站点名单」）：
// 加进来就是同意助手在这个站点上读页面、用这台浏览器的登录；写请求另有审批（第四节「审的是写请求」）。
// 默认空。现在只有管理页读写这份名单：助手操作浏览器的通道（第三期）上线后由它在每次请求前查，
// 名单之外的一律拒绝。所以这里的模型只管存、校验和匹配，不带“已经生效”的假设。

export const ASSISTANT_SITES_STORAGE_KEY = "omem.assistant.sites";

export function normalizeAssistantSites(value: unknown): string[] {
  return normalizeHostPatterns(value);
}

/** 读名单；没存过返回空数组（不回写：关掉再打开管理页不会凭空写出一个空名单）。 */
export async function loadAssistantSites(area: StorageAreaLike, runtime?: RuntimeLike): Promise<string[]> {
  const items = await getStorageItems(area, [ASSISTANT_SITES_STORAGE_KEY], runtime);
  return normalizeAssistantSites(items[ASSISTANT_SITES_STORAGE_KEY]);
}

export function saveAssistantSites(area: StorageAreaLike, sites: readonly string[], runtime?: RuntimeLike): Promise<void> {
  // 存之前再过一遍 normalizer：响应式数组、重复项都不会原样落盘
  return setStorageItems(area, { [ASSISTANT_SITES_STORAGE_KEY]: normalizeAssistantSites([...sites]) }, runtime);
}

/** 往名单里加一条：先校验，已经在名单里的也算失败（告诉本人不用再加）。 */
export function addAssistantSite(sites: readonly string[], input: string): HostPatternCheck & { sites?: string[] } {
  const check = checkHostPattern(input);
  if (!check.ok) return check;
  if (sites.includes(check.pattern)) return { ok: false, error: `${check.pattern} 已经在名单里了` };
  return { ...check, sites: [...sites, check.pattern] };
}

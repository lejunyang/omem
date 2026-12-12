import { TAB_SNAPSHOT_LIMIT, type TabInfo, type TabSnapshot, type TabSettings } from "../../shared/tabs/tab-tidy.ts";
import { redactUrl } from "../../shared/recording/recording.ts";
export interface TabSnapshotRecord { snapshot: TabSnapshot; urls: Record<number, string>; groupedIds: number[]; assistant?: boolean }
/** 比较地址忽略片段，保留查询和凭据；这个值只留在扩展里。 */
export function tabUrlIdentity(url: string): string { const parsed = new URL(url); parsed.hash = ""; return parsed.href; }
/** 访问时间未知时不替浏览器猜；本地规则和自动收起使用同一口径。 */
export function tabIdleMinutes(tab: chrome.tabs.Tab, now: number): number | undefined {
  const at = (tab as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed;
  return at ? Math.max(0, Math.floor((now - at) / 60000)) : undefined;
}
/** 纯函数以窗口为准排除无痕，重复代表在截断前选出，再按最近访问截断。 */
export function buildTabSnapshot(windows: chrome.windows.Window[], settings: TabSettings, groups: chrome.tabGroups.TabGroup[] = [], now = Date.now()): TabSnapshotRecord {
  const candidates: chrome.tabs.Tab[] = []; const skipped = { incognito: 0, nonHttp: 0 };
  for (const window of windows) {
    if (window.type !== "normal") continue;
    for (const tab of window.tabs ?? []) {
      if (window.incognito || tab.incognito) { skipped.incognito++; continue; }
      if (!tab.url || !/^https?:\/\//i.test(tab.url)) { skipped.nonHttp++; continue; }
      candidates.push(tab);
    }
  }
  const accessed = (t: chrome.tabs.Tab) => (t as chrome.tabs.Tab & { lastAccessed?: number }).lastAccessed ?? 0;
  candidates.sort((a, b) => accessed(b) - accessed(a) || a.id! - b.id!);
  const representatives = new Map<string, number>(); const urls: Record<number, string> = {};
  const tabs: TabInfo[] = candidates.slice(0, TAB_SNAPSHOT_LIMIT).map(tab => {
    const identity = tabUrlIdentity(tab.url!); const duplicateOf = representatives.get(identity); representatives.set(identity, duplicateOf ?? tab.id!);
    urls[tab.id!] = tab.url!; const url = new URL(tab.url!); const group = groups.find(g => g.id === tab.groupId); const idleMinutes = tabIdleMinutes(tab, now);
    return { tabId: tab.id!, windowId: tab.windowId, index: tab.index, title: (tab.title ?? "").slice(0, 300),
      url: (settings.urls === "origin" ? url.origin : redactUrl(tab.url!)).slice(0, 2048), host: url.hostname.slice(0, 256),
      pinned: tab.pinned, active: tab.active, audible: tab.audible ?? false, discarded: tab.discarded,
      ...(idleMinutes !== undefined ? { idleMinutes } : {}),
      ...(duplicateOf !== undefined ? { duplicateOf } : {}), ...(group ? { group: { id: group.id, title: (group.title ?? "").slice(0, 120), color: group.color } } : {}) };
  });
  return { snapshot: { takenAt: now, tabs, omitted: Math.max(0, candidates.length - tabs.length), urls: settings.urls, skipped }, urls,
    groupedIds: candidates.slice(0, TAB_SNAPSHOT_LIMIT).filter(t => t.groupId !== undefined && t.groupId !== -1).map(t => t.id!) };
}
/** 可选权限只管分组元数据，读全部标签页不受助手站点名单限制。 */
export async function takeTabSnapshot(settings: TabSettings): Promise<TabSnapshotRecord> {
  const permitted = await chrome.permissions.contains({ permissions: ["tabGroups"] });
  const [windows, groups] = await Promise.all([chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }),
    permitted ? chrome.tabGroups.query({}) : Promise.resolve([])]);
  return buildTabSnapshot(windows, settings, groups);
}

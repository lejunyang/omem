import { idleTabPlan, tabIsIdle, TAB_SETTINGS_KEY, TAB_AUTO_KEY, type TabAutoState, type TabSettings, type TabSnapshot, type TabPlan, type TabApplyResult } from "../../shared/tabs/tab-tidy.ts";
import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import type { TabTidyStore } from "../../shared/tabs/tab-tidy-store.ts";
import { buildTabSnapshot, tabIdleMinutes } from "./tab-tidy-snapshot.ts";
export const TAB_AUTO_ALARM = "omem.tabs.auto-stash";
export type { TabAutoState } from "../../shared/tabs/tab-tidy.ts";
/** 先筛闲置再截断，否则最近访问的三百页会把真正要收起的旧页挤出清单。 */
export function buildAutoTabSnapshot(windows: chrome.windows.Window[], settings: TabSettings, now = Date.now()) {
  return buildTabSnapshot(windows.map(window => ({ ...window, tabs: (window.tabs ?? []).filter(tab => tab.groupId === -1 && tabIsIdle({
    pinned: tab.pinned, active: tab.active, audible: tab.audible ?? false, idleMinutes: tabIdleMinutes(tab, now),
  }, settings)) })), settings, [], now);
}
/** tabGroups 权限没开也不能收起已有组；原始 groupId 由后台单独提供。 */
export function autoTabPlan(snapshot: TabSnapshot, settings: TabSettings, groupedIds: number[]): TabPlan {
  const grouped = new Set(groupedIds);
  return idleTabPlan({ ...snapshot, tabs: snapshot.tabs.filter(t => !t.group && !grouped.has(t.tabId)) }, settings);
}
export async function loadTabAutoState(): Promise<TabAutoState | null> {
  const raw = (await getStorageItems(chrome.storage.local, TAB_AUTO_KEY))[TAB_AUTO_KEY] as Partial<TabAutoState> | undefined;
  return typeof raw?.at === "number" && Number.isInteger(raw.count) && raw.count! >= 0 ? raw as TabAutoState : null;
}
/** 定时收起不弹窗口、不写图标角标；数量只通过消息和存储给侧边栏读。 */
export function createTabTidyAuto(store: TabTidyStore, run: () => Promise<TabApplyResult | null>) {
  async function configure() {
    if (!(await store.settings()).autoStash) {
      await chrome.alarms.clear(TAB_AUTO_ALARM);
      return;
    }
    // 重建同名 alarm 会重新等一天；后台重启和普通设置保存保留已有截止时间。
    const alarm = await chrome.alarms.get(TAB_AUTO_ALARM);
    if (alarm?.periodInMinutes !== 1440) await chrome.alarms.create(TAB_AUTO_ALARM, { periodInMinutes: 1440 });
  }
  async function tick() {
    if (!(await store.settings()).autoStash) return;
    const result = await run();
    if (result) await setStorageItems(chrome.storage.local, { [TAB_AUTO_KEY]: { at: Date.now(), count: result.stashed } });
  }
  function install() {
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === TAB_AUTO_ALARM) void tick().catch(() => undefined); });
    chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && TAB_SETTINGS_KEY in changes) void configure(); });
    void configure();
  }
  return { install, tick, configure };
}

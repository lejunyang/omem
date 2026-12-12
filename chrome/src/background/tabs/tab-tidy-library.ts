import { STASH_LIMIT, STASH_TAB_LIMIT, type TabTidyReason, type StoredTab, type TabStash, type TabGroupColor } from "../../shared/tabs/tab-tidy.ts";
import type { TabTidyStore } from "../../shared/tabs/tab-tidy-store.ts";
import { discardRestoredTab } from "./tab-tidy-restore.ts";
import { saveRestoredTabTitles, type RestoredTabTitle } from "../../shared/tabs/tab-tidy-restored.ts";
import { consumeStashedUndo } from "./tab-tidy-history.ts";
import type { StorageAreaLike } from "../../shared/extension-storage.ts";

export class TabTidyError extends Error {
  readonly reason: TabTidyReason;
  constructor(reason: TabTidyReason, message: string) { super(message); this.reason = reason; }
}
export type { TabTidyReason } from "../../shared/tabs/tab-tidy.ts";
/** 容量只在新增时检查，绝不为接收新组删除旧组。 */
export async function archiveTabStash(store: TabTidyStore, group: TabStash): Promise<void> {
  const old = await store.stash();
  if (old.length >= STASH_LIMIT) throw new TabTidyError("stash_full", "收起来的已经有 200 组，请先删除一组");
  if (group.tabs.length > STASH_TAB_LIMIT) throw new TabTidyError("stash_group_full", "一组最多收起 300 个标签页");
  await store.saveStash([...old, group]);
}
/** 一组按原顺序打开；超过十个时除第一个外等地址和标题再休眠，地址未提交则继续加载，失败保留原记录。 */
export async function openStoredTabs(tabs: StoredTab[], newWindow = false): Promise<{ opened: number; groupMetadata: boolean }> {
  const permitted = await chrome.permissions.contains({ permissions: ["tabGroups"] });
  const grouped = new Map<string, { ids: number[]; title: string; color: TabGroupColor }>();
  const titles: RestoredTabTitle[] = [];
  let windowId: number | undefined;
  if (newWindow) windowId = (await chrome.windows.create({ type: "normal", url: "about:blank" })).id;
  let placeholder: number | undefined;
  if (windowId !== undefined) placeholder = (await chrome.tabs.query({ windowId }))[0]?.id;
  for (let i = 0; i < tabs.length; i++) {
    const stored = tabs[i];
    const created = await chrome.tabs.create({ url: stored.url, pinned: stored.pinned, active: i === 0, ...(windowId !== undefined ? { windowId } : {}) });
    // 锁定第一项的窗口，后续不随用户切换窗口而分散。
    windowId ??= created.windowId;
    let id = created.id!;
    if (tabs.length > 10 && i > 0) {
      const restored = await discardRestoredTab(id, stored); id = restored.id;
      if (restored.title !== undefined) titles.push({ tabId: id, url: stored.url, title: restored.title });
    }
    if (permitted && stored.group && !stored.pinned) {
      const key = JSON.stringify(stored.group); const group = grouped.get(key) ?? { ...stored.group, ids: [] };
      group.ids.push(id); grouped.set(key, group);
    }
  }
  for (const group of grouped.values()) {
    // 恢复期间用户切换窗口也不能把已打开的页搬去当前窗口。
    const id = await chrome.tabs.group({ tabIds: group.ids, createProperties: { windowId: windowId! } });
    await chrome.tabGroups.update(id, { title: group.title, color: group.color });
  }
  if (placeholder !== undefined) await chrome.tabs.remove(placeholder);
  if (titles.length) await saveRestoredTabTitles(chrome.storage.session, titles, new Set((await chrome.tabs.query({})).map(t => t.id!)));
  return { opened: tabs.length, groupMetadata: permitted };
}
/** 所有修改由服务的全局队列串行调用，避免应用和改名互相覆盖。 */
export function createTabTidyLibrary(store: TabTidyStore, session: StorageAreaLike) {
  async function stashCommand(input: { action: "list" | "rename" | "remove" | "open"; id?: string; tabIndex?: number; name?: string; newWindow?: boolean; keep?: boolean }) {
    const all = await store.stash();
    if (input.action === "list") return { stash: all };
    const group = all.find(g => g.id === input.id);
    if (!group) throw new TabTidyError("not_found", "这组已经不在收起来的里面了");
    if (input.tabIndex !== undefined && !group.tabs[input.tabIndex]) throw new TabTidyError("not_found", "这个标签页已经不在这一组里了");
    // 旧撤销记录归一化需要修改前的位置；只复制正在修改的组。
    const original = all.map(g => g === group ? { ...g, tabs: [...g.tabs] } : g);
    let opened: { opened: number; groupMetadata: boolean } | undefined;
    if (input.action === "rename") group.name = input.name!;
    else {
      if (input.action === "open") opened = await openStoredTabs(input.tabIndex === undefined ? group.tabs : [group.tabs[input.tabIndex]], input.newWindow);
      // 页面已经打开就消费引用，即使随后写列表失败，也不能让撤销再打开一份。
      if (input.action === "open") await consumeStashedUndo(session, original, group.id, input.tabIndex, false);
      if (input.action === "remove" || !input.keep) {
        if (input.tabIndex === undefined) all.splice(all.indexOf(group), 1);
        else { group.tabs.splice(input.tabIndex, 1); if (!group.tabs.length) all.splice(all.indexOf(group), 1); }
      }
    }
    await store.saveStash(all);
    // 列表写成功后才移动位置；写失败时其他待撤销项仍指向原来的位置。
    if (input.action === "remove" || input.action === "open" && !input.keep) await consumeStashedUndo(session, original, group.id, input.tabIndex, true);
    return { stash: all, ...opened };
  }
  async function closedCommand(input: { action: "list" | "open" | "clear"; id?: string }) {
    const all = await store.closed();
    if (input.action === "clear") { await store.saveClosed([]); return { closed: [] }; }
    if (input.action === "open") {
      const tab = all.find(t => t.id === input.id); if (!tab) throw new TabTidyError("not_found", "这个标签页已过期或被清空");
      await openStoredTabs([{ ...tab, pinned: false }]);
    }
    return { closed: all };
  }
  return { stashCommand, closedCommand };
}

import { STASH_LIMIT, STASH_TAB_LIMIT, type TabTidyReason, type StoredTab, type TabStash, type TabGroupColor } from "../shared/tab-tidy.ts";
import type { TabTidyStore } from "../shared/tab-tidy-store.ts";

export class TabTidyError extends Error {
  readonly reason: TabTidyReason;
  constructor(reason: TabTidyReason, message: string) { super(message); this.reason = reason; }
}
export type { TabTidyReason } from "../shared/tab-tidy.ts";
/** 容量只在新增时检查，绝不为接收新组删除旧组。 */
export async function archiveTabStash(store: TabTidyStore, group: TabStash): Promise<void> {
  const old = await store.stash();
  if (old.length >= STASH_LIMIT) throw new TabTidyError("stash_full", "收起来的已经有 200 组，请先删除一组");
  if (group.tabs.length > STASH_TAB_LIMIT) throw new TabTidyError("stash_group_full", "一组最多收起 300 个标签页");
  await store.saveStash([...old, group]);
}
/** 流式响应可能先提交地址、后解析标题；两者共用五秒期限，避免休眠页只留下临时网址标题。 */
async function waitBeforeDiscard(id: number): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (true) {
    const tab = await chrome.tabs.get(id);
    // Chromium 的临时标题可能省略协议和末尾斜杠；加载完成的无标题页也可以休眠。
    const title = tab.title?.replace(/^https?:\/\//, "").replace(/\/$/, "");
    const address = tab.url?.replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (tab.url && (tab.status === "complete" || title && title !== address)) return true;
    const remaining = deadline - Date.now();
    // 标题一直不到也不延长加载；只有地址尚未提交时才保留正常加载，避免导航丢失。
    if (remaining <= 0) return Boolean(tab.url);
    await new Promise(resolve => setTimeout(resolve, Math.min(50, remaining)));
  }
}
/** 一组按原顺序打开；超过十个时除第一个外等地址和标题再休眠，地址未提交则继续加载，失败保留原记录。 */
export async function openStoredTabs(tabs: StoredTab[], newWindow = false): Promise<{ opened: number; groupMetadata: boolean }> {
  const permitted = await chrome.permissions.contains({ permissions: ["tabGroups"] });
  const grouped = new Map<string, { ids: number[]; title: string; color: TabGroupColor }>();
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
    if (tabs.length > 10 && i > 0 && await waitBeforeDiscard(id)) {
      // discard 可能替换标签页；恢复分组必须使用返回的新 id。
      const discarded = await chrome.tabs.discard(id); id = discarded?.id ?? id;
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
  return { opened: tabs.length, groupMetadata: permitted };
}
/** 所有修改由服务的全局队列串行调用，避免应用和改名互相覆盖。 */
export function createTabTidyLibrary(store: TabTidyStore) {
  async function stashCommand(input: { action: "list" | "rename" | "remove" | "open"; id?: string; tabIndex?: number; name?: string; newWindow?: boolean; keep?: boolean }) {
    const all = await store.stash();
    if (input.action === "list") return { stash: all };
    const group = all.find(g => g.id === input.id);
    if (!group) throw new TabTidyError("not_found", "这组已经不在收起来的里面了");
    if (input.tabIndex !== undefined && !group.tabs[input.tabIndex]) throw new TabTidyError("not_found", "这个标签页已经不在这一组里了");
    let opened: { opened: number; groupMetadata: boolean } | undefined;
    if (input.action === "rename") group.name = input.name!;
    else {
      if (input.action === "open") opened = await openStoredTabs(input.tabIndex === undefined ? group.tabs : [group.tabs[input.tabIndex]], input.newWindow);
      if (input.action === "remove" || !input.keep) {
        if (input.tabIndex === undefined) all.splice(all.indexOf(group), 1);
        else { group.tabs.splice(input.tabIndex, 1); if (!group.tabs.length) all.splice(all.indexOf(group), 1); }
      }
    }
    await store.saveStash(all); return { stash: all, ...opened };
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

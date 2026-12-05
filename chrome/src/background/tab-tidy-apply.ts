import { tabNeedsExplicitChoice, TAB_LAST_APPLY_KEY, normalizeStoredTabs, type TabApplyInput, type TabApplyProgress, type TabApplyResult, type StoredTab, type TabStash } from "../shared/tab-tidy.ts";
import { getStorageItems, setStorageItems, type StorageAreaLike } from "../shared/extension-storage.ts";
import { tabApplyResultSchema } from "../../../src/remote/browser-tabs-contract.ts";
import { tabUrlIdentity, type TabSnapshotRecord } from "./tab-tidy-snapshot.ts";
import { archiveTabStash, openStoredTabs, TabTidyError } from "./tab-tidy-library.ts";
import type { TabTidyStore } from "../shared/tab-tidy-store.ts";
import { loadRestoredTabTitles } from "../shared/tab-tidy-restored.ts";
export type { TabSelection, TabApplyInput, TabApplyProgress } from "../shared/tab-tidy.ts";
export interface TabLastApply { result: TabApplyResult; tabs: StoredTab[]; stashIds: string[] }
/** worker 重启后仍能显示最近结果和撤销；坏值不写回。 */
export async function loadTabLastApply(area: StorageAreaLike): Promise<TabLastApply | null> {
  const value = (await getStorageItems(area, TAB_LAST_APPLY_KEY))[TAB_LAST_APPLY_KEY] as Partial<TabLastApply> | undefined;
  const parsed = tabApplyResultSchema.safeParse(value?.result);
  if (!parsed.success) return null;
  return { result: parsed.data, tabs: normalizeStoredTabs(value?.tabs), stashIds: Array.isArray(value?.stashIds) ? value.stashIds.filter(id => typeof id === "string") : [] };
}
/** 应用入口由 tab-tidy-service 的同一条队列串行调用，通道没有此入口。 */
export async function applyTabPlan(input: TabApplyInput, record: TabSnapshotRecord, store: TabTidyStore,
  session: StorageAreaLike, progress: (value: TabApplyProgress) => void = () => {}, source: TabStash["source"] = "plan"): Promise<TabApplyResult> {
  const selected = new Set(input.selection.tabIds); const explicit = new Set(input.selection.explicitTabIds);
  const edited = JSON.stringify(input.plan) !== JSON.stringify({ ...input.plan,
    groups: input.plan.groups.map((g, i) => ({ ...g, title: input.selection.groupTitles?.[i] ?? g.title })),
    stash: input.plan.stash.map((g, i) => ({ ...g, name: input.selection.stashNames?.[i] ?? g.name })) })
    || [...input.plan.groups.flatMap(g => g.tabIds), ...input.plan.stash.flatMap(g => g.tabIds), ...input.plan.close.map(t => t.tabId)].some(id => !selected.has(id));
  const result: TabApplyResult = { grouped: 0, closed: 0, stashed: 0, skipped: [], decision: edited ? "edited" : "applied", warnings: [] };
  const last: TabLastApply = { result, tabs: [], stashIds: [] };
  const leaving = new Set([...input.plan.close.map(t => t.tabId), ...input.plan.stash.flatMap(g => g.tabIds)]);
  const total = leaving.size + input.plan.groups.flatMap(g => g.tabIds).length; let done = 0;
  const skipped = new Set<number>();
  const skip = (id: number, why: TabApplyResult["skipped"][number]["why"]) => { if (!skipped.has(id)) { result.skipped.push({ tabId: id, why }); skipped.add(id); } };
  const warn = (code: NonNullable<TabApplyResult["warnings"]>[number]) => { if (!result.warnings!.includes(code)) result.warnings!.push(code); };
  async function check(id: number): Promise<chrome.tabs.Tab | undefined> {
    const tab = await chrome.tabs.get(id).catch(() => undefined);
    if (!tab) { skip(id, "gone"); return; }
    const url = tab.pendingUrl ?? tab.url;
    if (!url || tabUrlIdentity(url) !== tabUrlIdentity(record.urls[id])) { skip(id, "navigated"); return; }
    if (!selected.has(id)) { skip(id, "unchecked"); return; }
    if (source === "auto" && tab.groupId !== -1) { skip(id, "protected"); return; }
    if (tabNeedsExplicitChoice({ pinned: tab.pinned, active: tab.active, audible: tab.audible ?? false }) && !explicit.has(id)) { skip(id, "protected"); return; }
    return tab;
  }
  const saveLast = () => setStorageItems(session, { [TAB_LAST_APPLY_KEY]: last });
  const permitted = await chrome.permissions.contains({ permissions: ["tabGroups"] });
  const restoredTitles = new Map((await loadRestoredTabTitles(session)).map(t => [t.tabId, t]));
  /** 单项执行前重读，不把生成方案时的 flags 当现在的保护状态。 */
  async function stored(tab: chrome.tabs.Tab): Promise<StoredTab> {
    const group = permitted && tab.groupId !== -1 ? await chrome.tabGroups.get(tab.groupId).catch(() => undefined) : undefined;
    const restored = restoredTitles.get(tab.id!);
    // 休眠页可能仍显示临时网址标题；只对同址且未唤醒的页使用恢复时记录的标题。
    const title = tab.discarded && restored && tabUrlIdentity(restored.url) === tabUrlIdentity(tab.url!) ? restored.title : tab.title ?? "";
    return { url: tab.url!, title, pinned: tab.pinned, ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
      ...(group ? { group: { title: group.title ?? "", color: group.color } } : {}) };
  }
  /** 最后一批离开前先开替代页；未勾选或跳过的页也算窗口里剩下的页。 */
  async function preserveWindow(tab: chrome.tabs.Tab) {
    const tabs = await chrome.tabs.query({ windowId: tab.windowId });
    if (tabs.every(t => leaving.has(t.id!) && selected.has(t.id!) && !skipped.has(t.id!))) await chrome.tabs.create({ windowId: tab.windowId, active: false });
  }
  async function remove(id: number, saved: StoredTab, kind: "closed" | "stashed") {
    const tab = await check(id); if (!tab) return;
    await preserveWindow(tab);
    // 开替代页和读存储都可能让页面换地址，最后一次核对紧贴关闭入口。
    if (!await check(id)) return;
    await chrome.tabs.remove(id); result[kind]++; last.tabs.push(saved); await saveLast();
  }
  for (const [i, group] of input.plan.groups.entries()) {
    const candidates: number[] = [];
    for (const id of group.tabIds) if (await check(id)) candidates.push(id);
    // 最后核对时重取窗口；用户可能在看方案期间把页面拖到另一个窗口。
    const windows = new Map<number, number[]>();
    for (const id of candidates) { const tab = await check(id); if (tab) { const ids = windows.get(tab.windowId) ?? []; ids.push(id); windows.set(tab.windowId, ids); } }
    if (windows.size && !permitted) warn("tab_groups_permission_required");
    for (const [windowId, current] of windows) {
      try {
        // Chrome 默认在当前窗口建新组，会把其他窗口的页搬走；必须指定目标窗口。
        const groupId = await chrome.tabs.group({ tabIds: current, createProperties: { windowId } }); result.grouped += current.length;
        if (permitted) await chrome.tabGroups.update(groupId, { title: input.selection.groupTitles?.[i] ?? group.title, ...(group.color ? { color: group.color } : {}) });
      } catch { for (const id of current) skip(id, "failed"); }
    }
    done += group.tabIds.length; progress({ phase: "group", done, total });
  }
  for (const [i, group] of input.plan.stash.entries()) {
    const tabs = new Map<number, StoredTab>();
    const ordered = [...group.tabIds].sort((a, b) => {
      const first = record.snapshot.tabs.find(t => t.tabId === a)!; const second = record.snapshot.tabs.find(t => t.tabId === b)!;
      return first.windowId - second.windowId || first.index - second.index;
    });
    for (const id of ordered) { const tab = await check(id); if (tab) tabs.set(id, await stored(tab)); }
    if (tabs.size) {
      const archive: TabStash = { id: crypto.randomUUID(), name: input.selection.stashNames?.[i] ?? group.name, createdAt: Date.now(), source, tabs: [...tabs.values()] };
      try {
        await archiveTabStash(store, archive); last.stashIds.push(archive.id); await saveLast();
      } catch (error) {
        warn(error instanceof TabTidyError && (error.reason === "stash_full" || error.reason === "stash_group_full") ? error.reason : "storage_failed");
        for (const id of tabs.keys()) skip(id, "failed"); tabs.clear();
      }
      for (const [id, saved] of tabs) { try { await remove(id, saved, "stashed"); } catch { skip(id, "failed"); } }
    }
    done += group.tabIds.length; progress({ phase: "stash", done, total });
  }
  for (const item of input.plan.close) {
    const tab = await check(item.tabId);
    if (tab) {
      try {
        const saved = await stored(tab);
        try {
          await store.saveClosed([...(await store.closed()), { id: crypto.randomUUID(), closedAt: Date.now(), url: saved.url, title: saved.title,
            ...(saved.favIconUrl ? { favIconUrl: saved.favIconUrl } : {}), reason: item.reason }]);
        } catch { throw new TabTidyError("storage_failed", "最近关闭记录没有写成功"); }
        await remove(item.tabId, saved, "closed");
      } catch (error) { if (error instanceof TabTidyError && error.reason === "storage_failed") warn("storage_failed"); skip(item.tabId, "failed"); }
    }
    done++; progress({ phase: "close", done, total });
  }
  await saveLast(); progress({ phase: "done", done: total, total }); return result;
}
/** 撤销只重新打开真正关掉的页，原分组不回滚。成功后才移除撤销记录。 */
export async function undoTabApply(store: TabTidyStore, session: StorageAreaLike) {
  const last = await loadTabLastApply(session); if (!last) return { opened: 0 };
  const opened = await openStoredTabs(last.tabs);
  const stash = await store.stash(); await store.saveStash(stash.filter(g => !last.stashIds.includes(g.id)));
  await setStorageItems(session, { [TAB_LAST_APPLY_KEY]: null }); return opened;
}

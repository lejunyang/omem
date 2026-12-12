import { z } from "zod";
import { TAB_LAST_APPLY_KEY, normalizeStoredTabs, tabStorageList, type StoredTab, type TabStash, type TabApplyResult } from "../../shared/tabs/tab-tidy.ts";
import { getStorageItems, setStorageItems, type StorageAreaLike } from "../../shared/extension-storage.ts";
import { tabApplyResultSchema } from "../../../../src/adapters/remote/browser/browser-tabs-contract.ts";

const stashRefSchema = z.object({ stashId: z.string().min(1), tabIndex: z.number().int().nonnegative() });
export interface TabLastApply {
  result: TabApplyResult;
  closedTabs: StoredTab[];
  stashIds: string[];
  /** 索引跟随收起列表删除而移动；打开保留副本时只消费引用，不删除列表项。 */
  stashedTabs: z.infer<typeof stashRefSchema>[];
}
/** 旧记录先收起再关闭；按计数拆开，再逐条对应仍在库里的完整记录，不按 URL 去重。 */
function legacyStashRefs(tabs: StoredTab[], stash: TabStash[]): TabLastApply["stashedTabs"] {
  const remaining = tabs.map(tab => JSON.stringify(tab));
  return stash.flatMap(group => group.tabs.flatMap((tab, tabIndex) => {
    const index = remaining.indexOf(JSON.stringify(tab));
    if (index < 0) return [];
    remaining.splice(index, 1); return [{ stashId: group.id, tabIndex }];
  }));
}
/** worker 重启后保留结果和剩余撤销引用；坏数据及旧形状只在读取时归一化，不写回。 */
export async function loadTabLastApply(area: StorageAreaLike, stash: TabStash[]): Promise<TabLastApply | null> {
  const value = (await getStorageItems(area, TAB_LAST_APPLY_KEY))[TAB_LAST_APPLY_KEY];
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>; const parsed = tabApplyResultSchema.safeParse(raw.result);
  if (!parsed.success) return null;
  const stashIds = [...new Set(tabStorageList(raw.stashIds).filter((id): id is string => typeof id === "string"))];
  const legacy = "tabs" in raw && !("closedTabs" in raw);
  const tabs = tabStorageList(raw.tabs);
  return { result: parsed.data, stashIds,
    closedTabs: normalizeStoredTabs(legacy ? tabs.slice(parsed.data.stashed) : raw.closedTabs),
    stashedTabs: legacy ? legacyStashRefs(normalizeStoredTabs(tabs.slice(0, parsed.data.stashed)), stashIds.flatMap(id => stash.filter(g => g.id === id)))
      : tabStorageList(raw.stashedTabs).flatMap(item => { const ref = stashRefSchema.safeParse(item); return ref.success && stashIds.includes(ref.data.stashId) ? [ref.data] : []; }),
  };
}
/** 打开或删除消耗指定位置；删除后更新后续位置，保留副本也不能在撤销时重复打开。 */
export async function consumeStashedUndo(area: StorageAreaLike, stash: TabStash[], id: string, tabIndex: number | undefined, removed: boolean) {
  const last = await loadTabLastApply(area, stash); if (!last || !last.stashIds.includes(id)) return;
  last.stashedTabs = last.stashedTabs.flatMap(ref => {
    if (ref.stashId !== id) return [ref];
    if (tabIndex === undefined || ref.tabIndex === tabIndex) return [];
    return [{ ...ref, tabIndex: removed && ref.tabIndex > tabIndex ? ref.tabIndex - 1 : ref.tabIndex }];
  });
  if (!last.stashedTabs.some(ref => ref.stashId === id)) last.stashIds = last.stashIds.filter(stashId => stashId !== id);
  await setStorageItems(area, { [TAB_LAST_APPLY_KEY]: last });
}

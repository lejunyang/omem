import { z } from "zod";
import { getStorageItems, setStorageItems, type StorageAreaLike } from "../extension-storage.ts";
import { storedTabSchema, tabStorageList } from "./tab-tidy.ts";

export const TAB_RESTORED_KEY = "omem.tabs.restoredTitles";
const restoredTitleSchema = storedTabSchema.pick({ url: true, title: true }).extend({ tabId: z.number().int().nonnegative() });
export type RestoredTabTitle = z.infer<typeof restoredTitleSchema>;

/** 休眠时还没收到标题的页，用扩展保存的元数据保底；缺键和坏值只读不回写。 */
export async function loadRestoredTabTitles(area: StorageAreaLike): Promise<RestoredTabTitle[]> {
  const raw = (await getStorageItems(area, TAB_RESTORED_KEY))[TAB_RESTORED_KEY];
  return tabStorageList(raw).flatMap(value => { const parsed = restoredTitleSchema.safeParse(value); return parsed.success ? [parsed.data] : []; });
}

/** 只保留仍然存在的标签页；新一轮恢复会覆盖同一编号的旧标题。 */
export async function saveRestoredTabTitles(area: StorageAreaLike, titles: RestoredTabTitle[], liveIds: Set<number>) {
  const merged = new Map((await loadRestoredTabTitles(area)).filter(t => liveIds.has(t.tabId)).map(t => [t.tabId, t]));
  for (const title of titles) merged.set(title.tabId, title);
  await setStorageItems(area, { [TAB_RESTORED_KEY]: [...merged.values()] });
}

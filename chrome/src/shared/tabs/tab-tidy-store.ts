import { getStorageItems, setStorageItems, setStorageItemsAndVerify, type StorageAreaLike, type RuntimeLike } from "../extension-storage.ts";
import { TAB_SETTINGS_KEY, TAB_STASH_KEY, TAB_CLOSED_KEY, TAB_PROPOSAL_KEY, TAB_SNAPSHOTS_KEY,
  normalizeTabSettings, normalizeTabStash, normalizeClosedTabs, normalizeTabProposal, tabStorageList,
  closedTabSchema, CLOSED_TTL, type TabSettings, type TabStash, type ClosedTab, type TabProposal } from "./tab-tidy.ts";
import { tabSnapshotSchema } from "../../../../src/adapters/remote/browser/browser-tabs-contract.ts";
import type { TabSnapshotRecord } from "../../background/tabs/tab-tidy-snapshot.ts";

/** Chrome 读回对象时会重排键；核对值和数组顺序，不能把键序变化误报为写失败。 */
function storageJson(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(storageJson).join(",")}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${storageJson(item)}`).join(",")}}`;
}

/** 持久化入口集中在这里；缺键、迁移和坏数据读取均不写回。 */
export function createTabTidyStore(local: StorageAreaLike, session: StorageAreaLike, runtime?: RuntimeLike) {
  const read = async (area: StorageAreaLike, key: string) => (await getStorageItems(area, key, runtime))[key];
  async function verified(key: string, value: unknown) {
    await setStorageItemsAndVerify(local, { [key]: value }, runtime);
    // 旧 key 已存在时仅检查“有 key”不够，必须读回这一整组，才能安全关掉页面。
    if (storageJson(await read(local, key)) !== storageJson(value)) throw new Error("标签页记录写入后核对失败");
  }
  async function closed(): Promise<ClosedTab[]> {
    const raw = await read(local, TAB_CLOSED_KEY); const value = normalizeClosedTabs(raw);
    // 只清理确实过期的合法记录；正常归一化不改写坏数据或缺失 key。
    if (tabStorageList(raw).some(item => { const p = closedTabSchema.safeParse(item); return p.success && p.data.closedAt < Date.now() - CLOSED_TTL; }))
      await verified(TAB_CLOSED_KEY, value);
    return value;
  }
  async function snapshots(): Promise<TabSnapshotRecord[]> {
    return tabStorageList(await read(session, TAB_SNAPSHOTS_KEY)).flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const r = item as TabSnapshotRecord; const parsed = tabSnapshotSchema.safeParse(r.snapshot);
      if (!parsed.success || !r.urls || typeof r.urls !== "object") return [];
      const urls: Record<number, string> = {};
      for (const t of parsed.data.tabs) { const u = r.urls[t.tabId]; if (typeof u !== "string" || !/^https?:\/\//i.test(u)) return []; urls[t.tabId] = u; }
      return [{ snapshot: parsed.data, urls, groupedIds: tabStorageList(r.groupedIds).filter((id): id is number => typeof id === "number" && parsed.data.tabs.some(t => t.tabId === id)),
        ...(r.assistant === true ? { assistant: true } : {}) }];
    });
  }
  return {
    settings: async () => normalizeTabSettings(await read(local, TAB_SETTINGS_KEY)),
    saveSettings: (value: TabSettings) => setStorageItems(local, { [TAB_SETTINGS_KEY]: normalizeTabSettings(value) }, runtime),
    stash: async () => normalizeTabStash(await read(local, TAB_STASH_KEY)), saveStash: (value: TabStash[]) => verified(TAB_STASH_KEY, value),
    closed, saveClosed: (value: ClosedTab[]) => verified(TAB_CLOSED_KEY, normalizeClosedTabs(value)),
    proposal: async () => normalizeTabProposal(await read(session, TAB_PROPOSAL_KEY)),
    saveProposal: (value: TabProposal | null) => setStorageItems(session, { [TAB_PROPOSAL_KEY]: value }, runtime),
    snapshots,
    async saveSnapshot(value: TabSnapshotRecord) {
      const proposal = normalizeTabProposal(await read(session, TAB_PROPOSAL_KEY));
      const old = (await snapshots()).filter(r => r.snapshot.takenAt !== value.snapshot.takenAt);
      // 最近八份加待处理方案那份；刷清单不会令正在看的方案失去核对地址。
      const overview = old.filter(r => r.assistant).at(-1);
      const keep = old.filter(r => r.snapshot.takenAt === proposal?.snapshotAt || r === overview || old.indexOf(r) >= old.length - 7);
      await setStorageItems(session, { [TAB_SNAPSHOTS_KEY]: [...keep, value] }, runtime);
    },
  };
}
export type TabTidyStore = ReturnType<typeof createTabTidyStore>;

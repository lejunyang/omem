import { getStorageItems, removeStorageItem, setStorageItems } from "../../shared/extension-storage.ts";
import type { MockCombination, MockTabState } from "../../shared/mock/mock-session.ts";

// 试用期间仍可刷新页面。还原点只随本标签页保存，不进站点继承或界面消息。
export type StoredMockTab = MockTabState & {
  beforeTrial?: Pick<MockTabState, "enabled" | "setIds" | "selections" | "drafts" | "remembered">;
};

const tabKey = (tab: number) => `omem.mock.tab.${tab}`;
const siteKey = (origin: string, owner: string) => `omem.mock.site.${JSON.stringify([owner, origin])}`;

export function createMockTabStore(area: chrome.storage.StorageArea = chrome.storage.session) {
  async function load(tab: number, origin: string, owner: string): Promise<StoredMockTab> {
    const site = siteKey(origin, owner);
    const key = tabKey(tab);
    const values = await getStorageItems(area, [site, key]);
    const prior = values[key] as StoredMockTab | undefined;
    if (prior?.origin === origin && prior.owner === owner) {
      // 旧版只留下提议正文，缺少预留集的空间、站点和版本，恢复到原有集供重新试用。
      if (prior.preview && !("revision" in prior.preview)) prior.preview = null;
      return prior;
    }
    const defaults = values[site] as (MockCombination & { inherit: boolean }) | undefined;
    return {
      origin, owner, enabled: true, setIds: [], selections: {}, inherit: true, ...defaults,
      sampling: false, sampleSession: crypto.randomUUID(), remembered: {}, drafts: {}, preview: null, runtime: null,
    };
  }
  async function save(tab: number, state: StoredMockTab, rememberSite = false): Promise<void> {
    const items: Record<string, unknown> = { [tabKey(tab)]: state };
    if (rememberSite) {
      const { enabled, setIds, selections, inherit } = state;
      items[siteKey(state.origin, state.owner)] = inherit ? { enabled, setIds, selections, inherit } : { inherit };
    }
    await setStorageItems(area, items);
  }
  return { load, save, remove: (tab: number) => removeStorageItem(area, tabKey(tab)) };
}

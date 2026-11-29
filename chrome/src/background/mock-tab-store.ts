import { getStorageItems, removeStorageItem, setStorageItems } from "../shared/extension-storage.ts";
import type { MockCombination, MockTabState } from "../shared/mock-session.ts";

const tabKey = (tab: number) => `omem.mock.tab.${tab}`;
const siteKey = (origin: string, owner: string) => `omem.mock.site.${JSON.stringify([owner, origin])}`;

export function createMockTabStore(area: chrome.storage.StorageArea = chrome.storage.session) {
  async function load(tab: number, origin: string, owner: string): Promise<MockTabState> {
    const site = siteKey(origin, owner);
    const key = tabKey(tab);
    const values = await getStorageItems(area, [site, key]);
    const prior = values[key] as MockTabState | undefined;
    if (prior?.origin === origin && prior.owner === owner) return prior;
    const defaults = values[site] as (MockCombination & { inherit: boolean }) | undefined;
    return {
      origin, owner, enabled: true, setIds: [], selections: {}, inherit: true, ...defaults,
      sampling: false, sampleSession: crypto.randomUUID(), remembered: {}, drafts: {}, preview: null, runtime: null,
    };
  }
  async function save(tab: number, state: MockTabState, rememberSite = false): Promise<void> {
    const items: Record<string, unknown> = { [tabKey(tab)]: state };
    if (rememberSite) {
      const { enabled, setIds, selections, inherit } = state;
      items[siteKey(state.origin, state.owner)] = inherit ? { enabled, setIds, selections, inherit } : { inherit };
    }
    await setStorageItems(area, items);
  }
  return { load, save, remove: (tab: number) => removeStorageItem(area, tabKey(tab)) };
}

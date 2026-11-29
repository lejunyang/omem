import { hostPatternUrlRegex } from "../shared/host-patterns.ts";
/** 页面尚未装好钩子时，DNR 先拒绝写方法；没有任务的标签页从不安装这些规则。 */
const BASE = 1_600_000;
const MAX = 1_700_000;
const resourceTypes = Object.values(chrome.declarativeNetRequest.ResourceType);
export function createBridgeNetworkGuard() {
  let next = BASE;
  const tabs = new Map<number, { ids: number[]; startup: number }>();
  let tail = Promise.resolve();
  function enqueue(work: () => Promise<void>) {
    const result = tail.then(work); tail = result.catch(() => undefined); return result;
  }
  const restored = chrome.declarativeNetRequest.getSessionRules().then(rules => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.filter(r => r.id >= BASE && r.id < MAX).map(r => r.id) }));
  async function arm(tabId: number, sites: string[]) {
    await restored;
    return enqueue(async () => {
      const old = tabs.get(tabId);
      const ids: number[] = []; const id = () => { const value = next++; ids.push(value); return value; };
      const rules: chrome.declarativeNetRequest.Rule[] = [{ id: id(), priority: 1, action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK }, condition: { tabIds: [tabId], resourceTypes } }];
      for (const site of sites) {
        const regexFilter = hostPatternUrlRegex(site);
        rules.push({ id: id(), priority: 2, action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, condition: { tabIds: [tabId], resourceTypes, regexFilter } });
      }
      const startup = id();
      rules.push({ id: startup, priority: 3, action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK }, condition: { tabIds: [tabId], requestMethods: ["post", "put", "patch", "delete"] as chrome.declarativeNetRequest.RequestMethod[], resourceTypes } });
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old?.ids ?? [], addRules: rules });
      tabs.set(tabId, { ids, startup });
    });
  }
  async function ready(tabId: number) {
    await restored;
    return enqueue(async () => {
      const tab = tabs.get(tabId); if (!tab) return;
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tab.startup] });
    });
  }
  async function remove(tabId: number) {
    await restored;
    return enqueue(async () => {
      const tab = tabs.get(tabId); if (!tab) return;
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: tab.ids }); tabs.delete(tabId);
    });
  }
  return { arm, ready, remove };
}

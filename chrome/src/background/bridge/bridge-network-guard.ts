import { hostPatternUrlRegex } from "../../shared/host-patterns.ts";
/** 页面尚未装好钩子时，DNR 先拒绝写方法；没有任务的标签页从不安装这些规则。 */
const BASE = 1_600_000;
const MAX = 1_700_000;
const resourceTypes = Object.values(chrome.declarativeNetRequest.ResourceType);
const WRITES = ["post", "put", "patch", "delete"] as chrome.declarativeNetRequest.RequestMethod[];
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
      // 名单外只挡两类：页面跳转（main_frame，转给本人决定要不要允许那个站点），以及写方法（页面钩子挡不住的通道的兜底，
      // 如 ping、表单以外的原生写）。名单外的 GET / HEAD 子资源（CDN 脚本、样式、图片、字体、第三方框架）照常加载：
      // 页面本来就会去拉它们，助手的 browser_fetch 只许同源，挡它们只会让一次点击就把任务停掉。
      const block = chrome.declarativeNetRequest.RuleActionType.BLOCK;
      const rules: chrome.declarativeNetRequest.Rule[] = [
        { id: id(), priority: 1, action: { type: block }, condition: { tabIds: [tabId], resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME] } },
        { id: id(), priority: 1, action: { type: block }, condition: { tabIds: [tabId], requestMethods: WRITES, resourceTypes } }
      ];
      for (const site of sites) {
        const regexFilter = hostPatternUrlRegex(site);
        rules.push({ id: id(), priority: 2, action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, condition: { tabIds: [tabId], resourceTypes, regexFilter } });
      }
      const startup = id();
      rules.push({ id: startup, priority: 3, action: { type: block }, condition: { tabIds: [tabId], requestMethods: WRITES, resourceTypes } });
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

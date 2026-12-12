import { inject, provide, type InjectionKey } from "vue";
import { useBridgeState, type BridgeContext } from "../../shared/bridge/use-bridge-state";

// 侧边栏里助手浏览器通道的状态只有一份：壳（横幅、「操作」的角标）和「操作」页都要读，
// 长连接也只能连一条（后台按它判断“侧边栏开着”）。壳里 provideBridge，页面里 useBridge 取同一份。

const KEY: InjectionKey<BridgeContext> = Symbol("omem-bridge");

/** 壳里调一次：连上后台，连着的窗口就是侧边栏所在的窗口。 */
export function provideBridge(): BridgeContext {
  const bridge = useBridgeState({ sideWindow: async () => (await chrome.windows.getCurrent().catch(() => undefined))?.id });
  provide(KEY, bridge);
  return bridge;
}

export function useBridge(): BridgeContext {
  const bridge = inject(KEY);
  if (!bridge) throw new Error("「操作」页要放在侧边栏的壳里（SidepanelApp 里 provideBridge）");
  return bridge;
}

/** 把助手在操作的标签页切到前台（「看这个标签页」）：先切标签页，再把它所在的窗口拿到前面。 */
export async function showTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
}

/** 管理页「允许助手使用的站点」：带 # 打开就落在那一类（OptionsApp.vue 的 # 路由）。 */
export function openSitesAdmin(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL("options.html#sites") }).catch(() => undefined);
}

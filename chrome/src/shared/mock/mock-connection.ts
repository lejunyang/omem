import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, normalizeConnections, resolveEndpoint } from "../connections.ts";
import { getStorageItems } from "../extension-storage.ts";
import { mockCacheScope } from "./mock-cache.ts";
import { MockSync } from "../../background/mock/mock-sync-service.ts";

export function connectionChanged(changes: Record<string, unknown>, area: string) {
  return area === "local" && (ACTIVE_CONNECTION_STORAGE_KEY in changes || CONNECTIONS_STORAGE_KEY in changes);
}

export async function currentMockConnection() {
  const config = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY]);
  const all = normalizeConnections(config[CONNECTIONS_STORAGE_KEY]);
  const active = all.find(c => c.id === (config[ACTIVE_CONNECTION_STORAGE_KEY] ?? all[0]?.id));
  const endpoint = active && resolveEndpoint(active, all);
  const owner = endpoint?.token && active ? await mockCacheScope(active.id, endpoint.base, endpoint.token) : "local";
  return { owner, server: endpoint?.token ? endpoint.base : null, sync: new MockSync(active ?? null, all) };
}

/**
 * 同一个扩展页面里收到的 omem 事件原样转一份（run、conversation 也在内）：侧边栏的“和助手说”靠它知道这一轮跑完了没有。
 * changed 事件照旧经后台转成 omem-mock:changed；这里不跨页面，别的页面各有自己的订阅。
 */
export const mockEventBus = new EventTarget();

/** 订阅属于可见的扩展页面（侧边栏、DevTools 面板），「观察」的处理结果也从这里转给后台。页面关闭自然断开；切换账号和断线重连时都重新核对列表。 */
export function watchMockChanges() {
  let controller: AbortController;
  const refresh = (event?: unknown) => chrome.runtime.sendMessage({ type: "omem-mock:invalidate", event }).catch(() => undefined);
  const syncWatches = () => chrome.runtime.sendMessage({ type: "omem-watch:sync" }).catch(() => undefined);
  async function start() {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    while (!signal.aborted) {
      try {
        const { sync, server } = await currentMockConnection();
        if (!server || signal.aborted) return;
        const stream = await sync.subscribe(event => {
          // 观察的处理结果：交给「观察」的后台重新对账（它按 lastResult.eventId 对上变化），不进 Mock 的刷新
          if (event.type === "changed" && event.entity === "browser-watch") { void syncWatches(); return; }
          mockEventBus.dispatchEvent(new CustomEvent("event", { detail: event }));
          if (event.type === "changed") void refresh(event);
        }, signal);
        void refresh();
        // 订阅断过：断开期间出来的处理结果收不到事件，连上时对一次账
        void syncWatches();
        await stream.done;
      } catch { /* 服务重启或暂时离线，等待后重新订阅。 */ }
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
  chrome.storage.onChanged.addListener((changes, area) => { if (connectionChanged(changes, area)) void start(); });
  window.addEventListener("pagehide", () => controller?.abort(), { once: true });
  void start();
}

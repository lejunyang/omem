import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { PAGE_CONTEXT_PORT, type PageContextState, type PageContextStateMessage, type PageContextWatchMessage } from "../../shared/here/page-context";
import type { OmemContext } from "../use-omem";

/**
 * 「这一页」的数据：侧边栏开着时连到后台（background/context-service.ts），告诉它窗口和 omem 连接，
 * 后台在当前网页停留 3 秒后查，把结果推回来。侧边栏关掉连接就断，后台就不查了。
 * service worker 被浏览器停掉时连接也会断：隔一会儿重连，后台重新看一次当前页（有缓存就不再查）。
 */
export function usePageContext(omem: OmemContext) {
  const state = ref<PageContextState | null>(null);
  let port: chrome.runtime.Port | null = null;
  let windowId: number | null = null;
  let closed = false;
  let retry = 0;

  function watchMessage(): PageContextWatchMessage | null {
    if (windowId === null) return null;
    return { type: "omem-here:watch", windowId, connected: omem.status.value.state === "ok", connectionId: omem.activeId.value };
  }

  function send(): void {
    const message = watchMessage();
    if (port && message) port.postMessage(message);
  }

  function connect(): void {
    if (closed) return;
    try {
      port = chrome.runtime.connect({ name: PAGE_CONTEXT_PORT });
    } catch {
      return;
    }
    port.onMessage.addListener((raw: unknown) => {
      const message = raw as Partial<PageContextStateMessage> | null;
      if (message?.type === "omem-here:state") state.value = message.state ?? null;
    });
    port.onDisconnect.addListener(() => {
      port = null;
      if (closed) return;
      window.clearTimeout(retry);
      retry = window.setTimeout(connect, 1000);
    });
    send();
  }

  onMounted(async () => {
    windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id ?? null;
    connect();
  });
  // 连上 / 断开 omem、换了连接：告诉后台（没连上时它只给地址）
  watch(() => [omem.status.value.state === "ok", omem.activeId.value] as const, send);
  onBeforeUnmount(() => {
    closed = true;
    window.clearTimeout(retry);
    port?.disconnect();
  });

  return { state };
}

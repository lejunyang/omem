import { onBeforeUnmount, onMounted, ref } from "vue";

// 侧边栏跟着的“这一页”：本窗口当前的网页标签页。当前标签页是扩展自己的页面（管理页、模拟器）时用最近看过的网页，
// 都不是网页时为 null（Mock 页据此说“这一页不是网页”）。和「诊断」页的做法一样（use-diagnostic.ts 的 findTarget），
// 这里只给 id 和地址，不读别的。

export interface WebTab {
  id: number;
  url: string;
  title: string;
}

export function useWebTab() {
  const tab = ref<WebTab | null>(null);
  const ready = ref(false);
  let windowId: number | undefined;
  let seq = 0;
  const ownPrefix = chrome.runtime.getURL("");

  async function reload(): Promise<void> {
    const my = ++seq;
    const tabs = await chrome.tabs.query(windowId === undefined ? { currentWindow: true } : { windowId }).catch(() => [] as chrome.tabs.Tab[]);
    const web = (item: chrome.tabs.Tab | undefined): WebTab | null =>
      item?.id !== undefined && /^https?:\/\//.test(item.url ?? "") ? { id: item.id, url: item.url!, title: item.title ?? "" } : null;
    const active = tabs.find((item) => item.active);
    let next: WebTab | null;
    if (active && !active.url?.startsWith(ownPrefix)) next = web(active);
    else next = web(tabs.filter((item) => !item.url?.startsWith(ownPrefix)).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)).find((item) => web(item)));
    if (my !== seq) return;
    // 同一个标签页、同一个地址不换对象：下游按 id 监听，不必每次都重读
    if (next?.id !== tab.value?.id || next?.url !== tab.value?.url) tab.value = next;
    else if (next && tab.value && next.title !== tab.value.title) tab.value = next;
    ready.value = true;
  }

  const onActivated = (info: { windowId: number }) => {
    if (windowId === undefined || info.windowId === windowId) void reload();
  };
  const onUpdated = (id: number, change: { url?: string; title?: string; status?: string }) => {
    if (change.url || change.title || id === tab.value?.id) void reload();
  };
  const onRemoved = (id: number) => {
    if (id === tab.value?.id) void reload();
  };
  onMounted(async () => {
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
    await reload();
  });
  onBeforeUnmount(() => {
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  });
  return { tab, ready, reload };
}

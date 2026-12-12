import { computed, onBeforeUnmount, onMounted, type Ref, ref, watch } from "vue";
import type { PageContextState } from "../../shared/here/page-context";
import { WATCH_CHANGED, WATCH_LOCATE_MISSING, WATCH_REQUEST_KEY, type WatchResponse, type WatchSideRequest } from "../../shared/watch/watch-messages";
import type { WatchLocator, WatchTask } from "../../shared/watch/watch-task";
import { locateWatch } from "../watch/watch-locate";
import { hereWatchCount } from "../../shared/watch/watch-view";

/**
 * 「这一页」那一行和单子里的观察任务（设计说明 3.1）：本地的（后台按「这一页」的标签页列出，只读 storage）为准；
 * omem 返回的 watches 组里本地没有的（别的浏览器建的）只列出来、链到规则页，数也算上（watch-view.ts 的 hereWatchCount）。
 * 单子里每条可以暂停 / 继续、跳到「观察」页那一条，有定位的还能在页面上滚到并闪一下那一块（locate）。
 */
export function useHereWatches(here: Ref<PageContextState | null>) {
  const local = ref<WatchTask[]>([]);
  let seq = 0;

  async function reload(): Promise<void> {
    const my = ++seq;
    const tabId = here.value?.tabId;
    if (tabId === undefined) {
      local.value = [];
      return;
    }
    const response = (await chrome.runtime.sendMessage({ type: "omem-watch:list", tabId }).catch(() => null)) as WatchResponse | null;
    if (my === seq) local.value = response?.ok && "tasks" in response ? response.tasks : [];
  }

  /** omem 那边这个地址上的任务里，本地没有的 */
  const remote = computed(() => {
    const group = here.value?.result?.groups.find((item) => item.id === "watches");
    const ids = new Set(local.value.map((task) => task.id));
    return (group?.items ?? []).filter((item): item is Extract<typeof item, { type: "watch" }> => item.type === "watch" && !ids.has(item.id));
  });
  const count = computed(() => {
    const group = here.value?.result?.groups.find((item) => item.id === "watches");
    return hereWatchCount(
      local.value.map((task) => task.id),
      group ? { total: group.total, ids: group.items.map((item) => (item.type === "watch" ? item.id : "")) } : null
    );
  });

  async function setPaused(id: string, paused: boolean): Promise<string | null> {
    const response = (await chrome.runtime.sendMessage({ type: "omem-watch:pause", id, paused }).catch((error: unknown) => ({ ok: false, error: String(error) }))) as WatchResponse | null;
    await reload();
    return response?.ok ? null : response?.error ?? "扩展后台没有回答";
  }

  /**
   * 在「这一页」的标签页上滚到并闪一下这一条观察的那一块：本地的用自己的定位，别的浏览器建的用 omem 返回的
   * （登记时的定位，按不可信数据处理，后台再校验）。成功回 null，失败回一句话（例如“这一页上找不到这一块”）。
   */
  async function locate(item: { url?: string; locator?: WatchLocator }): Promise<string | null> {
    const tabId = here.value?.tabId;
    if (tabId === undefined || !item.url || !item.locator) return WATCH_LOCATE_MISSING;
    try {
      await locateWatch(tabId, item.url, item.locator);
      return null;
    } catch (failure) {
      return (failure as Error).message;
    }
  }

  /** 跳到「观察」页并定位那一条：和页面上点胶囊同一个请求（omem.watch.request），「观察」页读到后滚过去 */
  async function focus(id: string): Promise<void> {
    const windowId = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
    const request: WatchSideRequest = { focus: id, at: Date.now(), ...(windowId === undefined ? {} : { windowId }) };
    await chrome.storage.session?.set({ [WATCH_REQUEST_KEY]: request }).catch(() => undefined);
  }

  const onMessage = (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === WATCH_CHANGED) void reload();
  };
  watch(() => [here.value?.tabId, here.value?.url], () => void reload());
  onMounted(() => {
    chrome.runtime.onMessage.addListener(onMessage);
    void reload();
  });
  onBeforeUnmount(() => chrome.runtime.onMessage.removeListener(onMessage));

  return { local, remote, count, setPaused, focus, locate };
}

export type HereWatches = ReturnType<typeof useHereWatches>;

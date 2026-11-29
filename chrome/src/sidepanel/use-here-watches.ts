import { computed, onBeforeUnmount, onMounted, type Ref, ref, watch } from "vue";
import type { PageContextState } from "../shared/page-context";
import { WATCH_CHANGED, WATCH_REQUEST_KEY, type WatchResponse, type WatchSideRequest } from "../shared/watch-messages";
import type { WatchTask } from "../shared/watch-task";
import { hereWatchCount } from "../shared/watch-view";

/**
 * 「这一页」那一行和单子里的盯住任务（设计说明 3.1）：本地的（后台按「这一页」的标签页列出，只读 storage）为准；
 * omem 返回的 watches 组里本地没有的（别的浏览器建的）只列出来、链到规则页，数也算上（watch-view.ts 的 hereWatchCount）。
 * 单子里每条可以暂停 / 继续、跳到「盯住」页那一条。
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

  /** 跳到「盯住」页并定位那一条：和页面上点胶囊同一个请求（omem.watch.request），「盯住」页读到后滚过去 */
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

  return { local, remote, count, setPaused, focus };
}

export type HereWatches = ReturnType<typeof useHereWatches>;

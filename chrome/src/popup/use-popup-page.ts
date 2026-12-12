import { computed, onBeforeUnmount, onMounted, ref, type Ref } from "vue";
import type { DiagnosticResponse } from "../shared/diagnostics/diagnostic-messages";
import { getStorageItems } from "../shared/extension-storage";
import {
  cachedPageContext,
  displayPageUrl,
  normalizePageContextCache,
  PAGE_CONTEXT_CACHE_KEY,
  pageContextCacheKey,
  pageContextUrl
} from "../shared/here/page-context";
import type { RecordingSession } from "../shared/recording/recording";
import { RECORD_CHANGED_MESSAGE, type RecordStateResponse } from "../shared/recording/recording-messages";
import type { WatchResponse } from "../shared/watch/watch-messages";
import { hereWatchCount } from "../shared/watch/watch-view";

// popup 里“这一页”那一块要的几样东西：当前标签页、报错数、omem 里有几项、是不是正在录制。
// popup 一失焦就关，这里只读一次（录制状态跟着后台的变化消息刷新），不触发任何查询：
// - 报错数问后台的诊断服务（omem-diag:summary），它只读已经攒下的；
// - “omem 里有几项”只读「这一页」的缓存（chrome.storage.session，后台写），没查过就不显示，不替侧边栏去查 omem。

export interface PopupTab {
  id: number;
  windowId: number;
  title: string;
  url: string;
  /** 显示用的地址：不带协议、遮掉密钥参数 */
  display: string;
  favIconUrl?: string;
  /** http(s) 或 file：能选元素、截图、录制 */
  web: boolean;
}

export function usePopupPage(activeConnectionId: Ref<string>) {
  const tab = ref<PopupTab | null>(null);
  const diag = ref<{ errors: number; requests: number } | null>(null);
  const recording = ref<RecordingSession | null>(null);
  const now = ref(Date.now());
  const cacheRaw = ref<unknown>(undefined);
  let timer: ReturnType<typeof setInterval> | undefined;

  /** 「这一页」缓存里这个地址查过的结果：条目总数；没查过、过期、换了连接都是 null。 */
  const hereCount = computed<number | null>(() => {
    const url = pageContextUrl(tab.value?.url);
    if (!url || !activeConnectionId.value) return null;
    const result = cachedPageContext(normalizePageContextCache(cacheRaw.value), pageContextCacheKey(activeConnectionId.value, url), now.value);
    if (!result) return null;
    // 观察任务单独一个胶囊（“观察 N”，以本地为准），不算进“omem 里有几项”
    const total = result.groups.filter((group) => group.id !== "watches").reduce((sum, group) => sum + group.total, 0);
    return total > 0 ? total : null;
  });

  /**
   * “观察 N”：这一页上的观察任务。问后台的本地任务（omem-watch:list 带标签页，只读 storage，不发请求）；
   * 「这一页」缓存里 omem 返回的、本地没有的（别的浏览器建的）再加上（watch-view.ts 的 hereWatchCount）。
   */
  const watchIds = ref<string[] | null>(null);
  const watchCount = computed<number>(() => {
    if (!watchIds.value) return 0;
    const url = pageContextUrl(tab.value?.url);
    const result = url && activeConnectionId.value ? cachedPageContext(normalizePageContextCache(cacheRaw.value), pageContextCacheKey(activeConnectionId.value, url), now.value) : null;
    const group = result?.groups.find((item) => item.id === "watches");
    return hereWatchCount(watchIds.value, group ? { total: group.total, ids: group.items.map((item) => ("id" in item ? item.id : "")) } : null);
  });

  const recordingSeconds = computed(() => (recording.value ? Math.max(0, Math.floor((now.value - recording.value.startedAt) / 1000)) : 0));

  const onMessage = (message: unknown) => {
    if ((message as { type?: unknown } | null)?.type === RECORD_CHANGED_MESSAGE) void loadRecording();
  };

  onMounted(async () => {
    chrome.runtime.onMessage.addListener(onMessage);
    timer = setInterval(() => (now.value = Date.now()), 1000);
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [] as chrome.tabs.Tab[]);
    if (active?.id !== undefined) {
      const url = active.url ?? "";
      tab.value = {
        id: active.id,
        windowId: active.windowId,
        title: active.title || url || "这个标签页",
        url,
        display: displayPageUrl(url),
        favIconUrl: active.favIconUrl,
        web: /^(https?|file):/i.test(url)
      };
    }
    await Promise.all([loadDiagnostics(), loadCache(), loadRecording(), loadWatches()]);
  });
  onBeforeUnmount(() => {
    chrome.runtime.onMessage.removeListener(onMessage);
    if (timer) clearInterval(timer);
  });

  async function loadDiagnostics(): Promise<void> {
    if (!tab.value?.web) return;
    const response = (await chrome.runtime.sendMessage({ type: "omem-diag:summary", tabId: tab.value.id }).catch(() => null)) as DiagnosticResponse | null;
    if (response?.ok) diag.value = { errors: response.summary.errorCount, requests: response.summary.failedRequestCount };
  }

  async function loadCache(): Promise<void> {
    // 只读：写入只由后台的 context-service 做（chrome/AGENTS.md「这一页」的缓存）。
    if (!chrome.storage.session) return;
    const items = await getStorageItems(chrome.storage.session, [PAGE_CONTEXT_CACHE_KEY]).catch(() => ({}) as Record<string, unknown>);
    cacheRaw.value = items[PAGE_CONTEXT_CACHE_KEY];
  }

  async function loadWatches(): Promise<void> {
    if (!tab.value?.web) return;
    const response = (await chrome.runtime.sendMessage({ type: "omem-watch:list", tabId: tab.value.id }).catch(() => null)) as WatchResponse | null;
    watchIds.value = response?.ok && "tasks" in response ? response.tasks.map((task) => task.id) : null;
  }

  async function loadRecording(): Promise<void> {
    const state = (await chrome.runtime.sendMessage({ type: "omem-record:state" }).catch(() => null)) as RecordStateResponse | null;
    recording.value = state?.ok && state.session?.status === "recording" ? state.session : null;
  }

  return { tab, diag, hereCount, watchCount, recording, recordingSeconds };
}

/** 计时：02:13；超过一小时 1:02:13。 */
export function formatElapsed(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

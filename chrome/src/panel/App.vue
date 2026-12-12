<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { NetworkRecord } from "../shared/network/network";
import { mockCommand } from "../shared/mock/mock-messages";
import { useMockTab } from "../shared/mock/panel/use-mock-tab";
import UiDialogHost from "../shared/ui/UiDialogHost.vue";
import { useDeviceEmulationContext } from "../shared/device/use-device-emulation-context";
import { useUserStateContext } from "../shared/user-state/use-user-state-context";
import DeviceEmulationPanel from "./components/DeviceEmulationPanel.vue";
import MockEditorPage from "./components/mock/MockEditorPage.vue";
import NetworkPage from "./components/NetworkPage.vue";
import PanelNav, { type PanelPage } from "./components/PanelNav.vue";
import RequestContextMenu from "./components/RequestContextMenu.vue";
import ResourceSearchPanel from "./components/ResourceSearchPanel.vue";
import UserStatePanel from "./components/UserStatePanel.vue";
import { useInspectedViewportWatcher } from "./use-inspected-viewport-watcher";
import { type RealResponse, useMockEditor } from "./use-mock-editor";
import { providePanelContext, usePanelContext } from "./use-panel-context";
import { useResourceSearchContext } from "./use-resource-search-context";

// DevTools 的 omem 面板（设计说明第 4 节）：左边导航，右边当前页。App 只组合页面、绑定顶层状态（chrome/AGENTS.md）。
// 网络页的记录在 usePanelContext 里，切到别的页也一直在记，所以它放在这里而不是网络页里。
const panel = usePanelContext();
const userState = useUserStateContext();
const resourceSearch = useResourceSearchContext();
const deviceEmulation = useDeviceEmulationContext({
  source: "devtools",
  resolveTabId: () => chrome.devtools.inspectedWindow.tabId,
  resolveAvailableSize: getInspectedViewportSize
});
useInspectedViewportWatcher({
  resolveTabId: () => chrome.devtools.inspectedWindow.tabId,
  isEnabled: () => deviceEmulation.enabled.value
});
providePanelContext(panel);

const { cdpEnabled, closeRequestMenu, setCdpMode } = panel;
const page = ref<PanelPage>("network");
/** 被检查页面的地址：「登录态」新建档案时默认用它的站点；新建 Mock 集时默认用它的主机 */
const inspectedUrl = ref("");

// Mock：被检查的标签页的运行状态（和侧边栏、popup 是同一份），编辑状态（草稿）在 App 里建一次，切页不丢。
const inspectedTab = ref<number | null>(chrome.devtools.inspectedWindow.tabId);
const mockTab = useMockTab(inspectedTab, { hits: true });
const mockEditor = useMockEditor(mockTab, { inspectedUrl, realResponses });
const mockOn = computed(() => mockTab.active.value);

/**
 * 这一页的真实请求：网络页记下的（最近 300 条，正文没读的到用时再读）加上后台的采样（侧边栏开着 Mock 页时在采）。
 * “用真实响应填”、透传后改的预览、“从这一页的请求里加”都从这里找。
 */
async function realResponses(): Promise<RealResponse[]> {
  const fromPanel: RealResponse[] = panel.records.value.slice(-300).map((record) => ({
    method: record.method,
    url: record.url,
    status: record.status ?? 0,
    mimeType: record.mimeType,
    at: record.startedAt,
    body: record.bodyState === "loaded" && !record.bodyEncoding ? record.responseBody : undefined,
    load: async () => {
      if (record.bodyState === "unloaded") await panel.loadResponseBody(record);
      return record.bodyState === "loaded" && !record.bodyEncoding ? record.responseBody : undefined;
    }
  }));
  const reply = await mockCommand(chrome.devtools.inspectedWindow.tabId, "samples", {}).catch(() => null);
  const fromSamples: RealResponse[] = reply?.ok
    ? reply.value.map((sample) => ({ method: sample.method, url: sample.url, status: sample.status, mimeType: sample.contentType, at: sample.at, body: sample.responseBodyTruncated ? undefined : sample.responseBody }))
    : [];
  return [...fromPanel, ...fromSamples];
}

/** 网络页右键“加到 Mock 集”：读出正文，在当前的集里建接口和“真实”变体，跳到 Mock 页 */
async function addToMock(record: NetworkRecord): Promise<void> {
  closeRequestMenu();
  if (record.bodyState === "unloaded") await panel.loadResponseBody(record);
  await mockEditor.addFromRequest({
    method: record.method,
    url: record.url,
    status: record.status ?? 0,
    mimeType: record.mimeType,
    at: record.startedAt,
    body: record.bodyState === "loaded" && !record.bodyEncoding ? record.responseBody : undefined
  });
  page.value = "mock";
}

function readInspectedUrl(): void {
  chrome.devtools.inspectedWindow.eval("location.href", (result) => {
    if (typeof result === "string") inspectedUrl.value = result;
  });
}
const onNavigated = (url: string) => (inspectedUrl.value = url);
onMounted(() => {
  readInspectedUrl();
  chrome.devtools.network?.onNavigated?.addListener(onNavigated);
});
onBeforeUnmount(() => chrome.devtools.network?.onNavigated?.removeListener(onNavigated));

/** 切换登录态以后“刷新这个标签页”：刷新的是被检查的那个标签页。 */
function reloadInspected(): void {
  const reload = chrome.devtools.inspectedWindow.reload as ((options?: object) => void) | undefined;
  if (reload) reload({});
  else void chrome.tabs?.reload(chrome.devtools.inspectedWindow.tabId).catch(() => undefined);
}

async function getInspectedViewportSize(): Promise<{ width: number; height: number } | undefined> {
  // 自适应窗口需要目标页当前可用 viewport；DevTools 面板只能通过 inspectedWindow.eval 读取，读取失败时回退为不缩放。
  return new Promise((resolve) => {
    chrome.devtools.inspectedWindow.eval(
      "({ width: window.innerWidth, height: window.innerHeight })",
      (result, exceptionInfo) => {
        if (exceptionInfo || !result || typeof result !== "object") {
          resolve(undefined);
          return;
        }
        const size = result as { width?: unknown; height?: unknown };
        resolve(
          typeof size.width === "number" && typeof size.height === "number"
            ? { width: size.width, height: size.height }
            : undefined
        );
      }
    );
  });
}
</script>

<template>
  <div class="pn-app" @click="closeRequestMenu">
    <PanelNav v-model="page" :mock-on="mockOn" :cdp-on="cdpEnabled" @cdp="(on) => setCdpMode(on ? 'on' : 'off')" />

    <div class="pn-main">
      <NetworkPage v-if="page === 'network'" :mock-on="mockOn" />
      <MockEditorPage v-else-if="page === 'mock'" :editor="mockEditor" :real-responses="realResponses" />
      <UserStatePanel v-else-if="page === 'user-state'" :context="userState" :inspected-url="inspectedUrl" :tab-id="inspectedTab ?? -1" :reload-tab="reloadInspected" />
      <DeviceEmulationPanel v-else-if="page === 'device-emulation'" :context="deviceEmulation" />
      <ResourceSearchPanel v-else :context="resourceSearch" />
    </div>

    <RequestContextMenu @add-to-mock="addToMock" />
    <UiDialogHost />
  </div>
</template>

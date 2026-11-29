<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import UiDialogHost from "../shared/ui/UiDialogHost.vue";
import { useDeviceEmulationContext } from "../shared/use-device-emulation-context";
import { useUserStateContext } from "../shared/use-user-state-context";
import DeviceEmulationPanel from "./components/DeviceEmulationPanel.vue";
import MockManagerPanel from "./components/MockManagerPanel.vue";
import NetworkPage from "./components/NetworkPage.vue";
import PanelNav, { type PanelPage } from "./components/PanelNav.vue";
import RequestContextMenu from "./components/RequestContextMenu.vue";
import ResourceSearchPanel from "./components/ResourceSearchPanel.vue";
import UserStatePanel from "./components/UserStatePanel.vue";
import { useInspectedViewportWatcher } from "./use-inspected-viewport-watcher";
import { provideMockContext } from "./use-mock-context";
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
provideMockContext(panel);

const { cdpEnabled, closeRequestMenu, enabledMockCount, setCdpMode, showMockManager } = panel;
const page = ref<PanelPage>("network");
/** 被检查页面的地址：「登录态」新建档案时默认用它的站点 */
const inspectedUrl = ref("");

// Mock 页就是原来网络页上那块“全部 Mock”（MockManagerPanel，这次不改它的内容）：它靠 showMockManager 显示。
// 进 Mock 页时打开它；右键菜单“从这条请求建 Mock”会把它打开，这时跳到 Mock 页。
watch(page, (value) => (showMockManager.value = value === "mock"), { immediate: true });
watch(showMockManager, (open) => {
  if (open && page.value !== "mock") page.value = "mock";
});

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
    <PanelNav v-model="page" :mock-on="enabledMockCount > 0" :cdp-on="cdpEnabled" @cdp="(on) => setCdpMode(on ? 'on' : 'off')" />

    <div class="pn-main">
      <NetworkPage v-if="page === 'network'" />
      <section v-else-if="page === 'mock'" class="pn-page mock-page" data-testid="panel-mock-page">
        <header class="pn-bar">
          <strong>Mock</strong>
          <span class="ui-muted pn-bar-note ui-ellipsis">按组管理规则：命中的请求换响应头、换响应体或用脚本改；网络页右键一条请求也能直接建</span>
        </header>
        <!-- 旧的 Mock 编辑器原样放进来（里面还有原生控件）；新的接口 × 变体编辑等 Mock 新模型合进来以后再换 -->
        <div class="mock-page-body legacy-mock">
          <MockManagerPanel />
        </div>
      </section>
      <UserStatePanel v-else-if="page === 'user-state'" :context="userState" :inspected-url="inspectedUrl" :reload-tab="reloadInspected" />
      <DeviceEmulationPanel v-else-if="page === 'device-emulation'" :context="deviceEmulation" />
      <ResourceSearchPanel v-else :context="resourceSearch" />
    </div>

    <RequestContextMenu />
    <UiDialogHost />
  </div>
</template>

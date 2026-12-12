<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { openSidepanel } from "../background/sidepanel-service";
import type { PickResponse, PickStartMode } from "../shared/pick/pick-messages";
import { SIDEPANEL_OPEN_COMMAND } from "../shared/sidepanel";
import UiBadge from "../shared/ui/feedback/UiBadge.vue";
import UiBrand from "../shared/ui/icons/UiBrand.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiButtonGroup from "../shared/ui/controls/UiButtonGroup.vue";
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import UiDialogHost from "../shared/ui/UiDialogHost.vue";
import UiDot from "../shared/ui/feedback/UiDot.vue";
import UiExtraIcon from "../shared/ui/icons/UiExtraIcon.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import { attentionCount, operating } from "../shared/bridge/bridge-view";
import { useBridgeState } from "../shared/bridge/use-bridge-state";
import { useCdpMode } from "../shared/network/use-cdp-mode";
import { useOmem } from "../sidepanel/use-omem";
import PopupDevice from "./PopupDevice.vue";
import PopupLoginState from "./PopupLoginState.vue";
import PopupTabs from "./PopupTabs.vue";
import { useMockSwitch } from "./use-mock-switch";
import { formatElapsed, usePopupPage } from "./use-popup-page";

// popup（设计说明 chrome/docs/changes/surfaces/design.md 第 2 节）：只有这一页的状态和几个开关，点一下就走。
// 不放任何编辑表单：Mock、登录态、设备模拟的编辑在 DevTools 的 omem 面板，连接的管理在侧边栏（以后在管理页）。
// 从上到下：头部（连没连上 omem）→ 这一页（标题、地址、报错数、omem 里有几项）→ 选择和录制 → 四个开关 → 打开侧边栏。

// 连接状态和侧边栏用同一份做法（sidepanel/use-omem.ts）：读存着的连接，问一次 /api/me。
const omem = useOmem();
const { status, active, activeId } = omem;
const page = usePopupPage(activeId);
const { tab, diag, hereCount, watchCount, recording, recordingSeconds } = page;
const cdp = useCdpMode();
const mock = useMockSwitch(tab);
/** 助手在这台浏览器里操作（后台 bridge-service.ts）：有等批准、等登录的写“等你批准 N”，在做的写“助手在操作”；都没有不出。 */
const bridge = useBridgeState();
const assistant = computed(() => {
  const count = attentionCount(bridge.state.value);
  if (count) return { tone: "warn" as const, text: `等你批准 ${count}`, title: "助手有写请求等你批准或停在登录框 · 在侧边栏的「操作」里处理" };
  if (operating(bridge.state.value)) return { tone: "accent" as const, text: "助手在操作", title: "助手正在这台浏览器里操作 · 在侧边栏的「操作」里看、暂停或停下" };
  return null;
});
const pickError = ref("");
const shortcut = ref<string[]>([]);

const manifest = chrome.runtime.getManifest() as chrome.runtime.Manifest & { options_page?: string; options_ui?: unknown };
/** 管理页是 manifest 的 options_page（src/options/）；manifest 里没有时不放齿轮，免得点了没反应。 */
const hasManagePage = !!(manifest.options_page || manifest.options_ui);

const connection = computed(() => {
  const state = status.value;
  if (state.state === "ok") return { tone: "ok" as const, text: `已连上 ${active.value?.name ?? "omem"} · ${state.me.name}` };
  if (state.state === "checking") return { tone: "ring" as const, text: "正在连接 omem…" };
  if (state.state === "error" && active.value) return { tone: "danger" as const, text: state.relogin ? `${active.value.name} 还没有登录` : "没连上 omem" };
  return { tone: "danger" as const, text: "没连上 omem" };
});
const diagTotal = computed(() => (diag.value ? diag.value.errors + diag.value.requests : 0));
const diagTitle = computed(() => (diag.value ? `${diag.value.errors} 个报错、${diag.value.requests} 个失败的请求 · 在侧边栏的「诊断」里看` : ""));
const favLetter = computed(() => (tab.value?.title.trim().slice(0, 1) || "o").toUpperCase());

const pickItems: Array<{ value: PickStartMode; label: string; icon: "select" | "region" | "viewport" | "fullpage"; title: string; testid: string }> = [
  { value: "element", label: "选元素", icon: "select", title: "单击选中元素，看样式、量间距（Alt+Shift+X）", testid: "popup-pick-element" },
  { value: "region", label: "框区域", icon: "region", title: "拖动框选一块区域截图", testid: "popup-pick-region" },
  { value: "viewport", label: "可视区", icon: "viewport", title: "截当前看到的部分", testid: "popup-pick-viewport" },
  { value: "page", label: "整页", icon: "fullpage", title: "截整个页面", testid: "popup-pick-page" }
];

onMounted(async () => {
  const commands = await chrome.commands.getAll().catch(() => [] as chrome.commands.Command[]);
  const key = commands.find((command) => command.name === SIDEPANEL_OPEN_COMMAND)?.shortcut ?? "";
  shortcut.value = key ? key.split("+").filter(Boolean) : [];
});

// 从 popup 发起时当前页自动获得 activeTab 权限，不需要额外授权；开始后关掉 popup，免得挡住页面。
async function startPick(mode: PickStartMode): Promise<void> {
  pickError.value = "";
  const response = (await chrome.runtime.sendMessage({ type: "omem-pick:start", mode, tabId: tab.value?.id }).catch(() => undefined)) as PickResponse | undefined;
  if (response?.ok) {
    window.close();
    return;
  }
  pickError.value = response?.error || "这个页面上不能选元素和截图。";
}

/**
 * 打开侧边栏，可指定页面（诊断、录制……）。popup 里还有点击的手势，直接调 chrome.sidePanel.open；
 * 要显示的页记进 session（openSidepanel 同一套，见 shared/sidepanel.ts）。侧边栏不认识的页面 id 会回到上次那一页。
 */
async function openSide(view?: string): Promise<void> {
  const windowId = tab.value?.windowId ?? (await chrome.windows.getCurrent()).id;
  if (typeof windowId === "number") await openSidepanel(windowId, view).catch(() => undefined);
  window.close();
}

async function stopRecording(): Promise<void> {
  await chrome.runtime.sendMessage({ type: "omem-record:stop" }).catch(() => undefined);
  await openSide("record");
}

function openManagePage(): void {
  void chrome.runtime.openOptionsPage().catch(() => undefined);
  window.close();
}
</script>

<template>
  <main class="popup">
    <header class="pop-head">
      <UiBrand class="pop-brand" :size="22" />
      <div class="pop-head-main">
        <strong>omem 助手</strong>
        <span class="pop-conn" data-testid="popup-connection">
          <UiDot :tone="connection.tone" />
          <span class="ui-ellipsis" :title="connection.text">{{ connection.text }}</span>
        </span>
      </div>
      <UiButton v-if="status.state !== 'ok' && status.state !== 'checking'" size="sm" data-testid="popup-connect" title="在侧边栏里连接或登录 omem" @click="openSide()">连接</UiButton>
      <UiButton v-if="hasManagePage" size="sm" variant="ghost" icon="gear" label="管理页" data-testid="popup-manage" @click="openManagePage" />
    </header>

    <section class="pop-sec" aria-label="这一页">
      <div class="pop-site">
        <img v-if="tab?.favIconUrl" class="pop-fav" :src="tab.favIconUrl" alt="" />
        <span v-else class="pop-fav is-letter" aria-hidden="true">{{ favLetter }}</span>
        <div class="pop-site-main">
          <span class="ui-ellipsis" :title="tab?.title" data-testid="popup-page-title">{{ tab?.title ?? "这个标签页" }}</span>
          <small class="ui-ellipsis" :title="tab?.display">{{ tab?.display ?? "" }}</small>
        </div>
      </div>
      <div v-if="assistant || diagTotal || hereCount || watchCount" class="pop-facts">
        <button v-if="assistant" type="button" class="pop-fact" :title="assistant.title" data-testid="popup-assistant" @click="openSide('act')">
          <UiBadge :tone="assistant.tone"><UiIcon name="hand" size="xs" />{{ assistant.text }}</UiBadge>
        </button>
        <button v-if="diagTotal" type="button" class="pop-fact" :title="diagTitle" data-testid="popup-diag" @click="openSide('diagnostic')">
          <UiBadge tone="danger"><UiIcon name="diag" size="xs" />{{ diagTotal }} 条报错</UiBadge>
        </button>
        <button v-if="watchCount" type="button" class="pop-fact" title="这一页上观察的内容 · 在侧边栏的「观察」里看" data-testid="popup-watch" @click="openSide('watch')">
          <UiBadge tone="accent"><UiIcon name="watch" size="xs" />观察 {{ watchCount }}</UiBadge>
        </button>
        <button v-if="hereCount" type="button" class="pop-fact" title="这一页在 omem 里有什么 · 在侧边栏里看" data-testid="popup-here" @click="openSide()">
          <UiBadge><UiIcon name="page" size="xs" />omem 里有 {{ hereCount }} 项</UiBadge>
        </button>
      </div>
    </section>

    <section class="pop-sec" aria-label="选择和录制">
      <UiButtonGroup :items="pickItems.map((item) => ({ ...item, disabled: !tab?.web }))" aria-label="选择" block @select="(mode) => startPick(mode as PickStartMode)" />
      <p v-if="pickError" class="pop-error" role="alert">{{ pickError }}</p>
      <p v-else-if="tab && !tab.web" class="pop-hint">这个页面上不能选元素、截图和录制。</p>
      <div v-if="recording" class="pop-rec is-live" data-testid="popup-recording">
        <UiDot tone="live" label="正在录制" />
        <span class="ui-grow">录制中 <b class="pop-mono">{{ formatElapsed(recordingSeconds) }}</b></span>
        <UiButton size="xs" data-testid="popup-record-stop" @click="stopRecording">停止</UiButton>
      </div>
      <button v-else type="button" class="pop-rec" :disabled="!tab?.web" data-testid="popup-record-start" @click="openSide('record')">
        <UiDot tone="danger" />
        <span class="ui-grow">开始录制</span>
        <small>在侧边栏里写目标</small>
      </button>
    </section>

    <section class="pop-toggles" aria-label="开关">
      <UiSetRow title="Mock" data-testid="popup-mock">
        <template #icon><UiIcon name="mock" /></template>
        <template #sub><span data-testid="popup-mock-summary" :title="mock.summary.value">{{ mock.summary.value }}</span></template>
        <UiCheckbox
          switch
          :model-value="mock.on.value && !!mock.set.value"
          :disabled="!mock.loaded.value || mock.busy.value || !mock.set.value"
          aria-label="Mock 总开关"
          data-testid="popup-mock-toggle"
          @change="mock.setOn"
        />
        <template v-if="mock.set.value || mock.noSet.value" #under>
          <UiSelect
            v-if="mock.set.value"
            size="sm"
            :model-value="mock.scene.value"
            :options="mock.sceneOptions.value"
            :disabled="mock.busy.value || !mock.set.value.scenes.length"
            aria-label="这个标签页用哪个场景"
            data-testid="popup-mock-scene"
            @change="(id) => mock.setScene(String(id))"
          />
          <div v-else class="pop-mock-none">
            <span>在侧边栏把这一页的接口存成场景，或跟助手说要什么数据</span>
            <UiButton size="xs" data-testid="popup-mock-side" @click="openSide('mock')">去侧边栏</UiButton>
          </div>
          <p v-if="mock.error.value" class="pop-error" role="alert">{{ mock.error.value }}</p>
        </template>
      </UiSetRow>
      <PopupLoginState :tab="tab" />
      <PopupDevice :tab="tab" :cdp-on="cdp.mode.value === 'on'" />
      <UiSetRow title="CDP 增强" sub="开启后 Chrome 顶部会出现调试提示条" divided>
        <template #icon><UiIcon name="plug" /></template>
        <UiCheckbox
          switch
          :model-value="cdp.mode.value === 'on'"
          aria-label="CDP 增强"
          data-testid="popup-cdp-toggle"
          @change="(on) => cdp.setMode(on ? 'on' : 'off')"
        />
      </UiSetRow>
      <!-- 整理标签页只有一个入口：几个开着、有没有待处理的方案，点了去侧边栏的「标签页」 -->
      <PopupTabs @open="openSide('tabs')" />
    </section>

    <footer class="pop-foot">
      <UiButton variant="primary" class="pop-open" data-testid="popup-open-sidepanel" @click="openSide()">
        <UiExtraIcon name="side" size="sm" />打开侧边栏
      </UiButton>
      <span v-if="shortcut.length" class="pop-keys" :title="`快捷键 ${shortcut.join('+')}`"><kbd v-for="key in shortcut" :key="key">{{ key }}</kbd></span>
    </footer>
    <UiDialogHost />
  </main>
</template>

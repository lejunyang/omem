<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { DEFAULT_DEVICE_PROFILES, getOrientedDeviceSize, type DeviceOrientation } from "../shared/device/device-emulation";
import { normalizeSimulatorUrl, simulatorFrameName } from "../shared/device/device-simulator";
import { loadDeviceProfilesFromStorage } from "../panel/persistent-state";
import UiBrand from "../shared/ui/icons/UiBrand.vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import UiInput from "../shared/ui/controls/UiInput.vue";
import UiNotice from "../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../shared/ui/controls/UiSegmented.vue";
import UiSelect from "../shared/ui/controls/UiSelect.vue";
import UiTextarea from "../shared/ui/controls/UiTextarea.vue";

// 居中模拟器：一个独立标签页，真实 iframe 放在缩放的设备外框里。控件都用 shared/ui 的组件（设计说明第 11 节）。

const query = new URLSearchParams(location.search);
const profiles = ref(DEFAULT_DEVICE_PROFILES);
const selectedId = ref(query.get("profile") || profiles.value[0].id);
const orientation = ref<DeviceOrientation>("portrait");
const address = ref(query.get("url") || "");
const frameUrl = ref("");
const frameKey = ref(0);
const error = ref("");
const ready = ref(false);
const busy = ref(false);
const touch = ref(true);
const width = ref(393);
const height = ref(852);
const dpr = ref(3);
const maxTouchPoints = ref(5);
const userAgent = ref("");
const platform = ref("");
const zoom = ref("fit");
// 不用 CDP 时（mode = "dnr"）：UA 请求头由 DNR 规则改，环境脚本靠 frame 名带参数、由已授权站点的内容脚本安装。
const frameName = ref(simulatorFrameName(null));
const missingOrigin = ref("");
const stage = ref<HTMLElement>();
const available = ref({ width: 800, height: 800 });
const applied = ref({ width: 393, height: 852, orientation: "portrait" as DeviceOrientation, touch: true });
const size = computed(() => getOrientedDeviceSize(applied.value, applied.value.orientation));
const scale = computed(() => zoom.value === "fit"
  ? Math.max(0.05, Math.min(1, (available.value.width - 72) / size.value.width, (available.value.height - 96) / size.value.height))
  : Number(zoom.value));
const profileOptions = computed(() => profiles.value.map((profile) => ({ value: profile.id, label: profile.name, hint: `${profile.width}×${profile.height}` })));
const orientationOptions = [
  { value: "portrait" as DeviceOrientation, label: "竖屏" },
  { value: "landscape" as DeviceOrientation, label: "横屏" }
];
const zoomOptions = [
  { value: "fit", label: "适应窗口" },
  { value: "1", label: "100%" },
  { value: "0.75", label: "75%" },
  { value: "0.5", label: "50%" }
];
/** 数字输入框：UiInput 的 v-model 是字符串，这里转成数字；清空时先记 0，应用时按默认值补。 */
const asNumber = (value: string) => Number(value) || 0;
let observer: ResizeObserver | undefined;
let currentTabId: number | undefined;
let operations = Promise.resolve();
let applyRevision = 0;

// 外框缩放只影响视觉尺寸；iframe 的 CSS 视口宽高始终保持用户设定，不代理键盘或文本输入。
function selectProfile() {
  const profile = profiles.value.find((item) => item.id === selectedId.value) ?? profiles.value[0];
  width.value = profile.width; height.value = profile.height; dpr.value = profile.deviceScaleFactor;
  touch.value = profile.touchEnabled; maxTouchPoints.value = profile.maxTouchPoints;
  userAgent.value = profile.userAgent; platform.value = profile.platform;
}

// 先应用 UA / DPR / touch 再创建 iframe，首个文档请求也要携带正确 UA。改变参数会重载内页。
function apply() {
  const revision = ++applyRevision;
  const snapshot = {
    ...profiles.value.find((item) => item.id === selectedId.value)!,
    width: Math.round(Math.min(10000, Math.max(1, width.value || 393))),
    height: Math.round(Math.min(10000, Math.max(1, height.value || 852))),
    deviceScaleFactor: Math.min(10, Math.max(0, dpr.value || 0)),
    touchEnabled: touch.value, maxTouchPoints: Math.round(Math.min(10, Math.max(0, maxTouchPoints.value || 0))),
    userAgent: userAgent.value, platform: platform.value
  };
  width.value = snapshot.width; height.value = snapshot.height;
  const direction = orientation.value;
  const nextAddress = address.value;
  busy.value = true;
  operations = operations.catch(() => undefined).then(async () => {
    error.value = "";
    try {
      const url = normalizeSimulatorUrl(nextAddress);
      const response = await chrome.runtime.sendMessage({ type: "omem-device:configure-simulator", profile: snapshot, orientation: direction });
      if (!response?.ok) throw new Error([response?.error, response?.recoveryHint].filter(Boolean).join(" ") || "无法连接浏览器调试接口。");
      if (revision !== applyRevision) return;
      applied.value = { width: snapshot.width, height: snapshot.height, orientation: direction, touch: snapshot.touchEnabled && snapshot.maxTouchPoints > 0 };
      const oriented = getOrientedDeviceSize(snapshot, direction);
      frameName.value = response.mode === "dnr"
        ? simulatorFrameName({
            environment: { ...oriented, deviceScaleFactor: snapshot.deviceScaleFactor, touchEnabled: snapshot.touchEnabled, maxTouchPoints: snapshot.maxTouchPoints, landscape: direction === "landscape" },
            userAgent: snapshot.userAgent,
            platform: snapshot.platform
          })
        : simulatorFrameName(null);
      const origin = `${new URL(url).origin}/*`;
      missingOrigin.value = response.mode === "dnr" && !(await chrome.permissions.contains({ origins: [origin] })) ? origin : "";
      frameUrl.value = url;
      frameKey.value += 1;
      ready.value = true;
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason);
    } finally { if (revision === applyRevision) busy.value = false; }
  });
  return operations;
}

// 跨域 frame 无法读取当前位置，明确重新载入地址栏地址，不冒充页面内后退/刷新。
function reloadFrame() { frameKey.value += 1; }

// 授权必须由点击触发；授权后重新载入，DNR 改 UA 和环境脚本才会生效。
async function grantOrigin() {
  if (!missingOrigin.value) return;
  if (await chrome.permissions.request({ origins: [missingOrigin.value] }).catch(() => false)) {
    missingOrigin.value = "";
    reloadFrame();
  }
}

async function openOriginal() {
  try { await chrome.tabs.create({ url: normalizeSimulatorUrl(address.value) }); }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason); }
}

// 子进程配置失败或用户取消调试连接时显示实际错误，不把画布存在视作模拟仍然有效。
function handleRuntimeMessage(message: { type?: string; tabId?: number; error?: string }) {
  if (message.type === "omem-device:simulator-error" && message.tabId === currentTabId) error.value = message.error || "模拟器连接失败。";
}

onMounted(async () => {
  currentTabId = (await chrome.tabs.getCurrent())?.id;
  chrome.runtime.onMessage.addListener(handleRuntimeMessage);
  profiles.value = await loadDeviceProfilesFromStorage();
  if (!profiles.value.some((profile) => profile.id === selectedId.value)) selectedId.value = profiles.value[0].id;
  selectProfile();
  observer = new ResizeObserver(([entry]) => { available.value = { width: entry.contentRect.width, height: entry.contentRect.height }; });
  if (stage.value) observer.observe(stage.value);
  await apply();
});
onBeforeUnmount(() => { observer?.disconnect(); chrome.runtime.onMessage.removeListener(handleRuntimeMessage); });
</script>

<template>
  <main class="sim-app">
    <header class="sim-header simulator-header">
      <div class="sim-brand"><UiBrand class="sim-mark" :size="26" /><div><strong>设备模拟器</strong><small>omem 助手 · 居中画布</small></div></div>
      <form class="sim-address" @submit.prevent="apply">
        <UiInput v-model="address" icon="globe" aria-label="网页地址" placeholder="https://example.com" />
        <UiButton type="submit" variant="primary" :disabled="busy">前往</UiButton>
      </form>
      <UiButton class="sim-open" icon="ext" @click="openOriginal">在普通标签页打开</UiButton>
    </header>
    <aside class="sim-settings" aria-label="模拟设置">
      <section class="sim-group">
        <h2>设备与显示</h2>
        <label class="ui-field"><span class="ui-field-label">设备预设</span><UiSelect v-model="selectedId" :options="profileOptions" aria-label="设备预设" data-testid="simulator-profile" @change="selectProfile" /></label>
        <div class="sim-two">
          <label class="ui-field"><span class="ui-field-label">宽 · px</span><UiInput :model-value="String(width)" type="number" min="1" max="10000" data-testid="simulator-width" @update:model-value="(value) => (width = asNumber(value))" /></label>
          <label class="ui-field"><span class="ui-field-label">高 · px</span><UiInput :model-value="String(height)" type="number" min="1" max="10000" data-testid="simulator-height" @update:model-value="(value) => (height = asNumber(value))" /></label>
        </div>
        <label class="ui-field"><span class="ui-field-label">像素比（DPR）</span><UiInput :model-value="String(dpr)" type="number" min="0" max="10" step="0.1" @update:model-value="(value) => (dpr = asNumber(value))" /></label>
        <div class="ui-field"><span class="ui-field-label">方向</span><UiSegmented v-model="orientation" :options="orientationOptions" aria-label="方向" block data-testid="simulator-orientation" /></div>
        <label class="ui-field"><span class="ui-field-label">画布缩放</span><UiSelect v-model="zoom" :options="zoomOptions" aria-label="画布缩放" /></label>
      </section>
      <section class="sim-group">
        <h2>输入与身份</h2>
        <UiCheckbox v-model="touch" data-testid="simulator-touch">模拟单指触摸</UiCheckbox>
        <p class="ui-hint">鼠标点击和拖动转成触摸事件；CSS 的 pointer / hover 媒体查询不变。</p>
        <label class="ui-field"><span class="ui-field-label">最大触摸点数</span><UiInput :model-value="String(maxTouchPoints)" type="number" min="0" max="10" @update:model-value="(value) => (maxTouchPoints = asNumber(value))" /></label>
        <details class="sim-more">
          <summary>浏览器身份</summary>
          <label class="ui-field"><span class="ui-field-label">User-Agent</span><UiTextarea v-model="userAgent" mono :rows="4" aria-label="User-Agent" /></label>
          <label class="ui-field"><span class="ui-field-label">Platform</span><UiInput v-model="platform" mono aria-label="Platform" /></label>
        </details>
      </section>
      <div class="sim-apply">
        <UiButton variant="primary" block data-testid="simulator-apply" :busy="busy" :disabled="busy" @click="apply">{{ busy ? "正在应用…" : "应用并载入" }}</UiButton>
        <p class="ui-hint">应用后重新载入地址栏的网页。常用的设备可以在 DevTools 的「设备模拟」里存下来。</p>
      </div>
      <details class="sim-more sim-limits">
        <summary>能模拟什么、不能模拟什么</summary>
        <p>画布是真实的 iframe：渲染清晰，键盘和响应式布局都正常。DPR、screen 和方向是改页面属性模拟的；CSS 分辨率、pointer / hover 媒体查询仍由桌面浏览器决定。触摸是鼠标转成的单指事件（不是可信的硬件事件），可以拖动滚动。要原生触摸、viewport meta、文字自动放大或多点手势，用原页面模拟。</p>
        <p>只对模拟器的内页放开嵌入限制，其余 CSP 保留。登录、第三方 Cookie、支付跳转和拒绝被嵌入的网站可能不兼容。UA 不会把引擎换成 Safari。</p>
      </details>
    </aside>
    <section ref="stage" class="sim-stage simulator-stage" aria-label="居中设备画布">
      <UiNotice v-if="error" class="sim-notice" tone="danger">{{ error }}</UiNotice>
      <UiNotice v-if="missingOrigin && !error" class="sim-notice" tone="warn">
        没开 CDP 增强：要让内页拿到模拟的 UA、屏幕尺寸和触摸，需要授权访问这个站点。
        <template #actions><UiButton size="xs" @click="grantOrigin">授权并重新载入</UiButton></template>
      </UiNotice>
      <div v-if="ready" class="sim-device-space" :style="{ width: `${size.width * scale}px`, height: `${size.height * scale}px` }">
        <div class="sim-device" :style="{ width: `${size.width}px`, height: `${size.height}px`, transform: `scale(${scale})` }">
          <!-- 禁止业务 frame 顶层导航劫持外壳；允许正常脚本、表单、下载与独立打开窗口。 -->
          <iframe :key="frameKey" :name="frameName" :src="frameUrl" title="模拟网页" data-testid="simulator-frame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" />
        </div>
        <div class="sim-caption">{{ size.width }} × {{ size.height }} · {{ Math.round(scale * 100) }}% · {{ applied.touch ? "触摸" : "鼠标" }}</div>
      </div>
      <div v-else-if="!error" class="sim-loading">正在准备设备…</div>
    </section>
    <footer class="sim-footer">
      <span class="ui-grow">真实网页 · 独立标签页 · 原来的页面不受影响</span>
      <span class="sim-foot-tip">页面空白？检查地址，或在普通标签页打开。</span>
      <UiButton size="sm" variant="ghost" icon="refresh" @click="reloadFrame">重新载入</UiButton>
    </footer>
  </main>
</template>

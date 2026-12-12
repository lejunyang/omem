<script setup lang="ts">
import { computed } from "vue";
import type { DeviceOrientation } from "../../shared/device/device-emulation";
import UiBadge from "../../shared/ui/feedback/UiBadge.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiExtraIcon from "../../shared/ui/icons/UiExtraIcon.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";
import { useCdpMode } from "../../shared/network/use-cdp-mode";
import type { DeviceEmulationContext, DeviceProfilePatch } from "../../shared/device/use-device-emulation-context";
import DeviceAdvancedSettings from "./DeviceAdvancedSettings.vue";

// DevTools 的「设备模拟」页：左边设备列表，右边改选中设备的尺寸、触摸、UA。popup 里只有开关和当前设备一句话。
// 两种模拟：居中模拟器（新标签页里的外框，不用 CDP）和在原页面启用（CDP 的 Emulation 域，CDP 增强关着时置灰）。
const props = defineProps<{ context: DeviceEmulationContext }>();
const cdp = useCdpMode();
const ctx = props.context;
const profile = computed(() => ctx.selectedProfile.value);
const orientations: Array<{ value: DeviceOrientation; label: string }> = [
  { value: "portrait", label: "竖屏" },
  { value: "landscape", label: "横屏" }
];

function update(patch: DeviceProfilePatch): void {
  void ctx.updateProfile(profile.value.id, patch);
}

/** 数字框：空的或不是数字时不写（不把 0 写进去把页面压扁） */
function numberFrom(event: Event): number | null {
  const value = Number((event.target as HTMLInputElement).value);
  return Number.isFinite(value) && (event.target as HTMLInputElement).value !== "" ? value : null;
}
function updateNumber(key: "width" | "height" | "deviceScaleFactor" | "maxTouchPoints", event: Event): void {
  const value = numberFrom(event);
  if (value !== null) update({ [key]: value } as DeviceProfilePatch);
}
</script>

<template>
  <section class="pn-page device-page" data-testid="device-emulation-panel">
    <header class="pn-bar">
      <strong>设备模拟</strong>
      <span class="ui-muted pn-bar-note ui-ellipsis">居中模拟器不用 CDP；在原页面启用要开 CDP 增强</span>
      <span class="ui-grow" />
      <UiButton size="sm" icon="refresh" label="刷新状态" data-testid="device-refresh" @click="ctx.refresh" />
      <UiButton size="sm" icon="ext" data-testid="device-open-simulator" @click="ctx.openSimulator">打开居中模拟器</UiButton>
      <UiButton v-if="ctx.enabled.value" size="sm" variant="danger" data-testid="device-disable" @click="ctx.disable">关掉原页面模拟</UiButton>
      <UiButton
        v-else
        size="sm"
        variant="accent"
        data-testid="device-enable"
        :disabled="cdp.mode.value !== 'on'"
        :title="cdp.mode.value === 'on' ? '' : '要开 CDP 增强（左下角）。不开时用居中模拟器。'"
        @click="ctx.enable"
      >
        在原页面启用
      </UiButton>
    </header>

    <UiNotice v-if="ctx.enabled.value || ctx.message.value" class="device-status" :tone="ctx.enabled.value ? 'ok' : 'default'" :live="false">
      <template v-if="ctx.enabled.value">这个标签页正在模拟 {{ profile.name }}（从{{ ctx.state.value?.source === "popup" ? " popup " : " DevTools " }}打开的）。</template>
      {{ ctx.message.value }}
    </UiNotice>

    <div class="pn-cols device-cols">
      <aside class="pn-pane" aria-label="设备">
        <div class="pn-pane-head">
          <strong>设备</strong>
          <span class="ui-grow" />
          <UiButton size="xs" variant="ghost" icon="plus" data-testid="device-create-profile" @click="ctx.createProfile">新增</UiButton>
        </div>
        <div
          v-for="item in ctx.profiles.value"
          :key="item.id"
          class="device-row"
          :class="{ 'is-on': item.id === profile.id }"
          role="button"
          tabindex="0"
          :aria-current="item.id === profile.id ? 'true' : undefined"
          data-testid="device-profile-row"
          @click="ctx.setSelectedProfileId(item.id)"
          @keydown.enter.prevent="ctx.setSelectedProfileId(item.id)"
          @keydown.space.prevent="ctx.setSelectedProfileId(item.id)"
        >
          <UiExtraIcon name="phone" size="sm" />
          <span class="ui-grow ui-ellipsis" :title="item.name">{{ item.name }}</span>
          <small class="ui-muted">{{ item.width }}×{{ item.height }}</small>
        </div>
      </aside>

      <main class="pn-pane pn-ed">
        <div class="pn-row">
          <span class="device-name"><UiInput size="sm" :model-value="profile.name" aria-label="设备名字" data-testid="device-name" @change="update({ name: ($event.target as HTMLInputElement).value })" /></span>
          <UiBadge v-if="profile.builtin" size="sm">内置</UiBadge>
          <span class="ui-grow" />
          <UiButton size="sm" variant="ghost" class="is-danger" data-testid="device-delete-profile" :disabled="profile.builtin" :title="profile.builtin ? '内置设备不能删' : ''" @click="ctx.deleteProfile(profile.id)">删除</UiButton>
        </div>

        <div class="device-grid">
          <section class="device-card">
            <span class="pn-lbl">尺寸和方向</span>
            <div class="pn-form-grid is-3">
              <label class="pn-field"><span>宽</span><UiInput size="sm" type="number" min="1" :model-value="String(profile.width)" data-testid="device-width" @change="updateNumber('width', $event)" /></label>
              <label class="pn-field"><span>高</span><UiInput size="sm" type="number" min="1" :model-value="String(profile.height)" data-testid="device-height" @change="updateNumber('height', $event)" /></label>
              <label class="pn-field"><span>DPR</span><UiInput size="sm" type="number" min="0" step="0.1" :model-value="String(profile.deviceScaleFactor)" data-testid="device-dpr" @change="updateNumber('deviceScaleFactor', $event)" /></label>
            </div>
            <UiSegmented
              size="xs"
              :model-value="ctx.settings.value.orientation"
              :options="orientations"
              aria-label="方向"
              data-testid="device-orientation"
              @change="(value) => ctx.setOrientation(value as DeviceOrientation)"
            />
            <p class="pn-help">在原页面模拟直接改视口，按 100% 显示；要外框、适应窗口或缩放，用居中模拟器。</p>
          </section>

          <section class="device-card">
            <span class="pn-lbl">触摸</span>
            <UiCheckbox :model-value="profile.mobile" data-testid="device-mobile" @change="(on) => update({ mobile: on })">按手机的视口排版（mobile）</UiCheckbox>
            <UiCheckbox :model-value="profile.touchEnabled" data-testid="device-touch" @change="(on) => update({ touchEnabled: on })">把鼠标当成触摸</UiCheckbox>
            <label class="pn-field is-inline"><span>触摸点数</span><UiInput size="sm" type="number" min="0" :model-value="String(profile.maxTouchPoints)" data-testid="device-touch-points" @change="updateNumber('maxTouchPoints', $event)" /></label>
            <p class="pn-help">普通标签页做不到原生设备工具栏那样完全代理输入，CSS 的 hover 可能还会触发。</p>
          </section>

          <section class="device-card is-wide">
            <span class="pn-lbl">UA 和平台</span>
            <label class="pn-field"><span>平台（navigator.platform）</span><UiInput size="sm" :model-value="profile.platform" data-testid="device-platform" @change="update({ platform: ($event.target as HTMLInputElement).value })" /></label>
            <label class="pn-field">
              <span>User-Agent</span>
              <UiTextarea mono :rows="3" :model-value="profile.userAgent" data-testid="device-user-agent" @change="update({ userAgent: ($event.target as HTMLTextAreaElement).value })" />
            </label>
          </section>

          <DeviceAdvancedSettings :context="ctx" />
        </div>
      </main>
    </div>
  </section>
</template>

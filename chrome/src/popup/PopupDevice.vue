<script setup lang="ts">
import { computed } from "vue";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiCheckbox from "../shared/ui/controls/UiCheckbox.vue";
import UiExtraIcon from "../shared/ui/icons/UiExtraIcon.vue";
import UiSetRow from "../shared/ui/UiSetRow.vue";
import { useDeviceEmulationContext } from "../shared/device/use-device-emulation-context";
import type { PopupTab } from "./use-popup-page";

// popup 的「设备模拟」一行：开关 + 现在是哪台设备。设备的尺寸、UA 这些细项在 DevTools 的「设备模拟」页。
// 在原页面模拟只能靠 CDP 的 Emulation 域，CDP 增强关着时开关置灰，给一个不用 CDP 的“居中模拟器”。
const props = defineProps<{ tab: PopupTab | null; cdpOn: boolean }>();
const context = useDeviceEmulationContext({ source: "popup", resolveTabId: () => props.tab?.id ?? null });

const device = computed(() => {
  const profile = context.selectedProfile.value;
  const landscape = context.settings.value.orientation === "landscape";
  const [w, h] = landscape ? [profile.height, profile.width] : [profile.width, profile.height];
  return `${profile.name} · ${w} × ${h}`;
});
const canToggle = computed(() => !!props.tab?.web && (props.cdpOn || context.enabled.value));
const sub = computed(() => {
  if (context.enabled.value) return `${device.value} · 这个标签页在用`;
  return device.value;
});

async function toggle(on: boolean): Promise<void> {
  if (on) await context.enable();
  else await context.disable();
}

async function openSimulator(): Promise<void> {
  await context.openSimulator();
  window.close();
}
</script>

<template>
  <UiSetRow title="设备模拟" :sub="sub" divided data-testid="popup-device">
    <template #icon><UiExtraIcon name="phone" /></template>
    <UiCheckbox
      switch
      :model-value="context.enabled.value"
      :disabled="!canToggle"
      aria-label="在这个标签页上模拟设备"
      data-testid="popup-device-toggle"
      @change="toggle"
    />
    <template v-if="!cdpOn && !context.enabled.value && tab?.web" #under>
      <span class="popup-under-line">
        在原页面模拟要开 CDP 增强 ·
        <UiButton size="xs" variant="ghost" data-testid="popup-device-simulator" @click="openSimulator">打开居中模拟器</UiButton>
      </span>
    </template>
  </UiSetRow>
</template>

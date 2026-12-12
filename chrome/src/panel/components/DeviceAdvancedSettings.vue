<script setup lang="ts">
import { computed } from "vue";
import UiCheckbox from "../../shared/ui/controls/UiCheckbox.vue";
import UiInput from "../../shared/ui/controls/UiInput.vue";
import UiSegmented from "../../shared/ui/controls/UiSegmented.vue";
import type { DeviceEmulationContext } from "../../shared/device/use-device-emulation-context";
import type { DeviceMetricDisplayFeatureOverride, DeviceMetricViewportOverride, DeviceMetricsAdvancedSettings } from "../../shared/device/device-emulation";
const props = defineProps<{ context: DeviceEmulationContext }>();
const numberValue = (event: Event) => Number((event.target as HTMLInputElement).value);
// 实验参数独立收口，常用配置不必承载完整 CDP 字段表单。
const updateSelectedProfile = (patch: { metricsAdvanced: DeviceMetricsAdvancedSettings }) => props.context.updateProfile(props.context.selectedProfile.value.id, patch);
async function updateAdvanced(patch: Partial<DeviceMetricsAdvancedSettings>): Promise<void> {
  // CDP 高级参数随设备配置持久化；每项都必须显式 enabled，避免默认值误下发导致真实页面滚动和渲染区域异常。
  await updateSelectedProfile({
    metricsAdvanced: {
      ...props.context.selectedProfile.value.metricsAdvanced,
      ...patch
    }
  });
}

async function updateAdvancedNumber(
  key: "scale" | "screenWidth" | "screenHeight" | "positionX" | "positionY",
  patch: { enabled?: boolean; value?: number }
): Promise<void> {
  await updateAdvanced({
    [key]: {
      ...props.context.selectedProfile.value.metricsAdvanced[key],
      ...patch
    }
  });
}

async function updateDontSetVisibleSize(patch: { enabled?: boolean; value?: boolean }): Promise<void> {
  await updateAdvanced({
    dontSetVisibleSize: {
      ...props.context.selectedProfile.value.metricsAdvanced.dontSetVisibleSize,
      ...patch
    }
  });
}

async function updateViewport(patch: Partial<DeviceMetricViewportOverride>): Promise<void> {
  await updateAdvanced({
    viewport: {
      ...props.context.selectedProfile.value.metricsAdvanced.viewport,
      ...patch
    }
  });
}

async function updateDisplayFeature(patch: Partial<DeviceMetricDisplayFeatureOverride>): Promise<void> {
  await updateAdvanced({
    displayFeature: {
      ...props.context.selectedProfile.value.metricsAdvanced.displayFeature,
      ...patch
    }
  });
}
const advanced = computed(() => props.context.selectedProfile.value.metricsAdvanced);
const numberKeys = ["scale", "screenWidth", "screenHeight", "positionX", "positionY"] as const;
const viewportKeys = ["x", "y", "width", "height", "scale"] as const;
</script>
<template>
  <section class="device-card is-wide">
    <details class="device-advanced">
      <summary>
        <span class="pn-lbl">CDP 高级参数</span>
        <span class="ui-muted pn-small">默认一个都不下发；勾上的才写进 Emulation.setDeviceMetricsOverride</span>
      </summary>
      <p class="pn-help">
        这些字段来自 CDP 文档，有几项是实验性的。viewport 一项文档写着“页面感知不到”，可能让滚动、fixed 元素或渲染区域出错，只在手动调试时用。
      </p>
      <div class="pn-form-grid is-3">
        <div v-for="key in numberKeys" :key="key" class="pn-field">
          <UiCheckbox size="sm" :model-value="advanced[key].enabled" @change="(on) => updateAdvancedNumber(key, { enabled: on })">{{ key }}</UiCheckbox>
          <UiInput
            size="sm"
            type="number"
            :min="key === 'scale' ? '0.1' : '0'"
            :step="key === 'scale' ? '0.1' : '1'"
            :disabled="!advanced[key].enabled"
            :model-value="String(advanced[key].value)"
            :data-testid="key === 'scale' ? 'device-advanced-scale' : undefined"
            @change="updateAdvancedNumber(key, { value: numberValue($event) })"
          />
        </div>
        <div class="pn-field">
          <UiCheckbox size="sm" :model-value="advanced.dontSetVisibleSize.enabled" @change="(on) => updateDontSetVisibleSize({ enabled: on })">dontSetVisibleSize</UiCheckbox>
          <UiCheckbox
            size="sm"
            :disabled="!advanced.dontSetVisibleSize.enabled"
            :model-value="advanced.dontSetVisibleSize.value"
            @change="(on) => updateDontSetVisibleSize({ value: on })"
          >
            值为 true
          </UiCheckbox>
        </div>
      </div>

      <UiCheckbox size="sm" :model-value="advanced.viewport.enabled" @change="(on) => updateViewport({ enabled: on })">viewport</UiCheckbox>
      <div class="pn-form-grid is-5">
        <label v-for="key in viewportKeys" :key="key" class="pn-field">
          <span>{{ key }}</span>
          <UiInput
            size="sm"
            type="number"
            :min="key === 'scale' ? '0.1' : '0'"
            :step="key === 'scale' ? '0.1' : '1'"
            :disabled="!advanced.viewport.enabled"
            :model-value="String(advanced.viewport[key])"
            @change="updateViewport({ [key]: numberValue($event) })"
          />
        </label>
      </div>

      <UiCheckbox size="sm" :model-value="advanced.displayFeature.enabled" @change="(on) => updateDisplayFeature({ enabled: on })">displayFeature</UiCheckbox>
      <div class="pn-form-grid is-3">
        <div class="pn-field">
          <span>orientation</span>
          <UiSegmented
            size="xs"
            :model-value="advanced.displayFeature.orientation"
            :options="[{ value: 'vertical', label: 'vertical', disabled: !advanced.displayFeature.enabled }, { value: 'horizontal', label: 'horizontal', disabled: !advanced.displayFeature.enabled }]"
            aria-label="displayFeature orientation"
            @change="(value) => updateDisplayFeature({ orientation: value === 'horizontal' ? 'horizontal' : 'vertical' })"
          />
        </div>
        <label v-for="key in (['offset', 'maskLength'] as const)" :key="key" class="pn-field">
          <span>{{ key }}</span>
          <UiInput
            size="sm"
            type="number"
            min="0"
            :disabled="!advanced.displayFeature.enabled"
            :model-value="String(advanced.displayFeature[key])"
            @change="updateDisplayFeature({ [key]: numberValue($event) })"
          />
        </label>
      </div>
    </details>
  </section>
</template>

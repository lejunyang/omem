<script setup lang="ts">
import { ref } from "vue";
import { isComposingKey } from "./keys";
import type { IconName } from "./icons";
import UiIcon from "./UiIcon.vue";
import "./controls.css";

/**
 * 单行输入（omem 网页 .input）。v-model 是字符串；enter 事件只在不是输入法组字时发
 * （中文输入法按回车选词不算提交，对应网页的 compositionGuard）。
 * icon 放在左边、kbd 放在右边（例如筛选框的 /）。别的属性（placeholder、aria-label、data-testid）落在 input 上。
 */
defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{ modelValue: string; size?: "md" | "sm"; mono?: boolean; icon?: IconName; kbd?: string }>(), { size: "md" });
const emit = defineEmits<{ "update:modelValue": [value: string]; enter: [event: KeyboardEvent] }>();
const input = ref<HTMLInputElement>();

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && !isComposingKey(event)) emit("enter", event);
}
defineExpose({ focus: () => input.value?.focus(), select: () => input.value?.select() });
</script>

<template>
  <span class="ui-input-wrap" :class="{ 'has-icon': props.icon, 'has-kbd': props.kbd }">
    <UiIcon v-if="props.icon" :name="props.icon" size="sm" />
    <input
      ref="input"
      v-bind="$attrs"
      class="ui-input"
      :class="[`is-${props.size}`, { 'is-mono': props.mono }]"
      :value="props.modelValue"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown="onKeydown"
    />
    <kbd v-if="props.kbd">{{ props.kbd }}</kbd>
  </span>
</template>

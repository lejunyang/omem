<script setup lang="ts">
import { computed, ref, useAttrs } from "vue";
import { isComposingKey } from "../keys";
import type { IconName } from "../icons/icons";
import UiIcon from "../icons/UiIcon.vue";
import "../controls.css";

/**
 * 单行输入（omem 网页 .input）。v-model 是字符串；enter 事件只在不是输入法组字时发
 * （中文输入法按回车选词不算提交，对应网页的 compositionGuard）。
 * icon 放在左边、kbd 放在右边（例如筛选框的 /）。
 * class 和 style 落在外层的 span 上（调用方定宽度、在 grid 里占几列都写在外层）；别的属性（placeholder、aria-label、
 * data-testid、type、事件）落在 input 上。以前 class 也给了 input，外层的宽度只能靠再包一层 span 来定。
 */
defineOptions({ inheritAttrs: false });
const attrs = useAttrs();
const wrapAttrs = computed(() => ({ class: attrs.class, style: attrs.style }));
const inputAttrs = computed(() => {
  const { class: _class, style: _style, ...rest } = attrs;
  return rest;
});
const props = withDefaults(defineProps<{ modelValue: string; size?: "md" | "sm"; mono?: boolean; icon?: IconName; kbd?: string }>(), { size: "md" });
const emit = defineEmits<{ "update:modelValue": [value: string]; enter: [event: KeyboardEvent] }>();
const input = ref<HTMLInputElement>();

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && !isComposingKey(event)) emit("enter", event);
}
defineExpose({ focus: () => input.value?.focus(), select: () => input.value?.select() });
</script>

<template>
  <span class="ui-input-wrap" v-bind="wrapAttrs" :class="{ 'has-icon': props.icon, 'has-kbd': props.kbd }">
    <UiIcon v-if="props.icon" :name="props.icon" size="sm" />
    <input
      ref="input"
      v-bind="inputAttrs"
      class="ui-input"
      :class="[`is-${props.size}`, { 'is-mono': props.mono }]"
      :value="props.modelValue"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown="onKeydown"
    />
    <kbd v-if="props.kbd">{{ props.kbd }}</kbd>
  </span>
</template>

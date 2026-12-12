<script setup lang="ts" generic="V extends string | number">
import { ref } from "vue";
import { rovingTarget } from "../keys";

/**
 * 分段（单选，照 omem 网页 components/UiSegmented）：几个互斥的选项并排，代替单选圈和很短的下拉。
 * role=radiogroup，方向键切换并移焦点；只有选中的那个在 Tab 顺序里。block 时等分铺满。
 */
const props = withDefaults(defineProps<{ modelValue: V; options: Array<{ value: V; label: string; title?: string; disabled?: boolean }>; ariaLabel: string; size?: "md" | "xs"; block?: boolean }>(), { size: "md" });
const emit = defineEmits<{ "update:modelValue": [value: V]; change: [value: V] }>();
const root = ref<HTMLElement>();

function pick(value: V): void {
  if (value === props.modelValue) return;
  emit("update:modelValue", value);
  emit("change", value);
}

function onKey(event: KeyboardEvent): void {
  const enabled = props.options.filter((o) => !o.disabled);
  const index = enabled.findIndex((o) => o.value === props.modelValue);
  const next = rovingTarget(event.key, Math.max(0, index), enabled.length);
  if (next === null) return;
  event.preventDefault();
  pick(enabled[next].value);
  root.value?.querySelectorAll<HTMLButtonElement>("button")[props.options.indexOf(enabled[next])]?.focus();
}
</script>

<template>
  <div ref="root" class="ui-seg" :class="[`is-${props.size}`, { 'is-block': props.block }]" role="radiogroup" :aria-label="props.ariaLabel" @keydown="onKey">
    <button
      v-for="option in props.options"
      :key="String(option.value)"
      type="button"
      role="radio"
      :class="{ 'is-on': option.value === props.modelValue }"
      :aria-checked="option.value === props.modelValue"
      :tabindex="option.value === props.modelValue ? 0 : -1"
      :title="option.title"
      :disabled="option.disabled"
      @click="pick(option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>

<style>
.ui-seg {
  display: inline-flex;
  gap: 2px;
  max-width: 100%;
  padding: 2px;
  overflow-x: auto;
  scrollbar-width: none;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--sunken);
}
.ui-seg > button {
  flex: none;
  height: 24px;
  padding: 0 9px;
  color: var(--ink-2);
  font-size: 12.5px;
  white-space: nowrap;
  border: 0;
  border-radius: 7px;
  background: none;
  cursor: pointer;
}
.ui-seg > button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ui-seg > button.is-on {
  color: var(--ink);
  font-weight: 550;
  background: var(--panel);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.ui-seg > button:focus-visible {
  outline-offset: -2px;
}
.ui-seg.is-block {
  display: flex;
}
.ui-seg.is-block > button {
  flex: 1 1 0;
  min-width: 0;
}
.ui-seg.is-xs > button {
  height: 20px;
  padding: 0 7px;
  font-size: 11.5px;
}
</style>

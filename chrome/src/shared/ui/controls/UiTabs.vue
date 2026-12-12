<script setup lang="ts" generic="V extends string">
import { ref } from "vue";
import { rovingTarget } from "../keys";

/**
 * 页签（omem 网页 .tabs）：一行文字页签带下划线，可以带计数；放不下时横向滚动（不压缩字）。
 * role=tablist，左右方向键、Home / End 切换并移焦点。页签对应的内容区由调用方放，
 * 用 panelId 把 aria-controls 连上。
 */
const props = defineProps<{ modelValue: V; tabs: Array<{ value: V; label: string; count?: number; testid?: string }>; ariaLabel: string; panelId?: string }>();
const emit = defineEmits<{ "update:modelValue": [value: V]; change: [value: V] }>();
const root = ref<HTMLElement>();

function pick(value: V): void {
  if (value === props.modelValue) return;
  emit("update:modelValue", value);
  emit("change", value);
}

function onKey(event: KeyboardEvent): void {
  const index = props.tabs.findIndex((t) => t.value === props.modelValue);
  const next = rovingTarget(event.key, Math.max(0, index), props.tabs.length);
  if (next === null) return;
  event.preventDefault();
  pick(props.tabs[next].value);
  root.value?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
}
</script>

<template>
  <div ref="root" class="ui-tabs" role="tablist" :aria-label="props.ariaLabel" @keydown="onKey">
    <button
      v-for="tab in props.tabs"
      :key="tab.value"
      type="button"
      role="tab"
      :class="{ 'is-on': tab.value === props.modelValue }"
      :aria-selected="tab.value === props.modelValue"
      :aria-controls="props.panelId"
      :tabindex="tab.value === props.modelValue ? 0 : -1"
      :data-testid="tab.testid"
      @click="pick(tab.value)"
    >
      {{ tab.label }}<span v-if="tab.count !== undefined" class="ui-tabs-count">{{ tab.count }}</span>
    </button>
  </div>
</template>

<style>
.ui-tabs {
  display: flex;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none;
  border-bottom: 1px solid var(--line);
}
.ui-tabs > button {
  display: inline-flex;
  flex: none;
  gap: 5px;
  align-items: center;
  margin-bottom: -1px;
  padding: 7px 10px;
  color: var(--muted);
  font-size: 13px;
  white-space: nowrap;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  cursor: pointer;
}
.ui-tabs > button:hover {
  color: var(--ink);
}
.ui-tabs > button.is-on {
  color: var(--ink);
  font-weight: 550;
  border-bottom-color: var(--ink);
}
.ui-tabs > button:focus-visible {
  outline-offset: -2px;
}
.ui-tabs-count {
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}
</style>

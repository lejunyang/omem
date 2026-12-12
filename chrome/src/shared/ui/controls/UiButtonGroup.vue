<script setup lang="ts" generic="V extends string">
import type { IconName } from "../icons/icons";
import UiIcon from "../icons/UiIcon.vue";

/**
 * 按钮组：几种分量相同的动作并排（「选择」的元素 / 区域 / 可视区 / 整页）。每个都是独立的动作，
 * 不是单选（单选用 UiSegmented）。layout=stack 图标在上字在下，等分铺满；row 一行图标加字。
 */
withDefaults(
  defineProps<{
    items: Array<{ value: V; label: string; icon?: IconName; title?: string; testid?: string; disabled?: boolean }>;
    ariaLabel: string;
    layout?: "stack" | "row";
    block?: boolean;
  }>(),
  { layout: "stack" }
);
const emit = defineEmits<{ select: [value: V] }>();
</script>

<template>
  <div class="ui-btn-group" :class="[`is-${layout}`, { 'is-block': block }]" role="group" :aria-label="ariaLabel">
    <button
      v-for="item in items"
      :key="item.value"
      type="button"
      :title="item.title"
      :disabled="item.disabled"
      :data-testid="item.testid"
      @click="emit('select', item.value)"
    >
      <UiIcon v-if="item.icon" :name="item.icon" :size="layout === 'row' ? 'sm' : 'md'" />
      <span>{{ item.label }}</span>
    </button>
  </div>
</template>

<style>
.ui-btn-group {
  display: inline-flex;
  max-width: 100%;
  overflow: hidden;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
}
.ui-btn-group.is-block {
  display: flex;
  width: 100%;
}
.ui-btn-group > button {
  display: inline-flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 6px 4px;
  color: var(--ink-2);
  font-size: 11.5px;
  white-space: nowrap;
  border: 0;
  background: none;
  cursor: pointer;
}
.ui-btn-group > button + button {
  border-left: 1px solid var(--line);
}
.ui-btn-group > button:hover:not(:disabled) {
  color: var(--ink);
  background: var(--hover);
}
.ui-btn-group > button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ui-btn-group > button:focus-visible {
  outline-offset: -2px;
}
.ui-btn-group > button > span {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ui-btn-group.is-row > button {
  flex-direction: row;
  gap: 5px;
  height: 28px;
  padding: 0 8px;
  font-size: 12.5px;
}
</style>

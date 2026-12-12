<script setup lang="ts" generic="V extends string">
import { nextChipValue } from "../keys";

/**
 * 胶囊（omem 网页没有，扩展新增；Mock 的维度和开关用）：
 * - mode=single：一组互斥的取值（维度），role=radiogroup；点已选的那个不变，除非 allowEmpty。
 * - mode=multi：可叠加的开关，每个是 role=checkbox，带一个小勾框。
 * 选择规则在 keys.ts 的 nextChipValue（有单元测试）。胶囊放不下时换行。
 */
const props = defineProps<{
  mode: "single" | "multi";
  modelValue: V | null | V[];
  options: Array<{ value: V; label: string; title?: string }>;
  ariaLabel: string;
  allowEmpty?: boolean;
}>();
const emit = defineEmits<{ "update:modelValue": [value: V | null | V[]]; change: [value: V | null | V[]] }>();

function isOn(value: V): boolean {
  return Array.isArray(props.modelValue) ? props.modelValue.includes(value) : props.modelValue === value;
}

function click(value: V): void {
  const next =
    props.mode === "multi"
      ? nextChipValue("multi", Array.isArray(props.modelValue) ? props.modelValue : [], value)
      : nextChipValue("single", Array.isArray(props.modelValue) ? null : props.modelValue, value, props.allowEmpty);
  emit("update:modelValue", next);
  emit("change", next);
}
</script>

<template>
  <div class="ui-chips" :role="props.mode === 'single' ? 'radiogroup' : 'group'" :aria-label="props.ariaLabel">
    <button
      v-for="option in props.options"
      :key="option.value"
      type="button"
      class="ui-chip"
      :class="{ 'is-on': isOn(option.value), 'is-tog': props.mode === 'multi' }"
      :role="props.mode === 'single' ? 'radio' : 'checkbox'"
      :aria-checked="isOn(option.value)"
      :title="option.title"
      @click="click(option.value)"
    >
      <i v-if="props.mode === 'multi'" class="ui-chip-box" aria-hidden="true" />
      <span>{{ option.label }}</span>
    </button>
  </div>
</template>

<style>
.ui-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}
.ui-chip {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  max-width: 100%;
  height: 26px;
  padding: 0 10px;
  color: var(--ink-2);
  font-size: 12.5px;
  white-space: nowrap;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  background: var(--panel);
  cursor: pointer;
}
.ui-chip > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ui-chip:hover {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.ui-chip.is-on {
  color: var(--accent);
  font-weight: 550;
  border-color: var(--accent);
  background: var(--accent-soft);
}
.ui-chip-box {
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 13px;
  height: 13px;
  border: 1.5px solid var(--line-strong);
  border-radius: 3px;
}
.ui-chip.is-on .ui-chip-box {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--accent);
}
.ui-chip.is-on .ui-chip-box::after {
  content: "";
  width: 6px;
  height: 3px;
  border-bottom: 1.5px solid currentColor;
  border-left: 1.5px solid currentColor;
  transform: rotate(-45deg) translate(1px, -1px);
}
</style>

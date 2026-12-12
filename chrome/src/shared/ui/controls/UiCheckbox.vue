<script setup lang="ts">
import UiIcon from "../icons/UiIcon.vue";

/**
 * 勾选和开关（照 omem 网页 components/UiCheckbox），不用原生 checkbox：
 * 一个 role=checkbox / switch 的方块，空格和回车切换，aria-checked 报状态（mixed 是“部分”）。
 * 名字写在默认插槽里；没有名字时给 ariaLabel。
 */
defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{ modelValue: boolean; switch?: boolean; mixed?: boolean; disabled?: boolean; ariaLabel?: string; size?: "md" | "sm" }>(), { size: "md" });
const emit = defineEmits<{ "update:modelValue": [value: boolean]; change: [value: boolean] }>();

function toggle(): void {
  if (props.disabled) return;
  emit("update:modelValue", !props.modelValue);
  emit("change", !props.modelValue);
}
</script>

<template>
  <label class="ui-check" :class="[`is-${props.size}`, { 'is-on': props.modelValue && !props.mixed, 'is-mixed': props.mixed, 'is-disabled': props.disabled }]" @click.prevent="toggle">
    <span
      class="ui-check-box"
      :class="{ 'is-switch': props.switch }"
      :role="props.switch ? 'switch' : 'checkbox'"
      :aria-checked="props.mixed ? 'mixed' : props.modelValue"
      :aria-disabled="props.disabled || undefined"
      :aria-label="props.ariaLabel"
      :tabindex="props.disabled ? -1 : 0"
      v-bind="$attrs"
      @keydown.space.prevent="toggle"
      @keydown.enter.prevent="toggle"
    >
      <UiIcon v-if="!props.switch && props.modelValue && !props.mixed" name="check" size="xs" />
      <span v-else-if="props.switch" class="ui-check-knob" />
    </span>
    <span v-if="$slots.default" class="ui-check-text"><slot /></span>
  </label>
</template>

<style>
.ui-check {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  min-width: 0;
  cursor: pointer;
  user-select: none;
}
.ui-check.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ui-check-text {
  min-width: 0;
}
.ui-check-box {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  color: var(--accent-ink);
  border: 1.5px solid var(--line-strong);
  border-radius: 4px;
  background: var(--panel);
  transition: background 0.12s, border-color 0.12s;
}
.ui-check-box .ui-icon {
  stroke-width: 2.6;
}
.ui-check:hover:not(.is-disabled) .ui-check-box:not(.is-switch) {
  border-color: var(--muted);
}
.ui-check.is-on .ui-check-box,
.ui-check.is-mixed .ui-check-box {
  border-color: var(--accent);
  background: var(--accent);
}
.ui-check.is-mixed .ui-check-box::after {
  content: "";
  width: 7px;
  height: 2px;
  border-radius: 1px;
  background: var(--accent-ink);
}
.ui-check-box:focus-visible {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.ui-check-box.is-switch {
  justify-content: flex-start;
  width: 28px;
  height: 16px;
  padding: 0 2px;
  border: 0;
  border-radius: 999px;
  background: var(--line-strong);
}
.ui-check.is-md .ui-check-box.is-switch {
  width: 30px;
  height: 17px;
}
.ui-check-knob {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
  transition: transform 0.15s;
}
.ui-check.is-on .ui-check-box.is-switch {
  background: var(--accent);
}
.ui-check.is-on .ui-check-knob {
  transform: translateX(12px);
}
.ui-check.is-md.is-on .ui-check-knob {
  transform: translateX(13px);
}
</style>

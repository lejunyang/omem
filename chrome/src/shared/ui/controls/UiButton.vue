<script setup lang="ts">
import type { IconName } from "../icons/icons";
import UiIcon from "../icons/UiIcon.vue";

/**
 * 按钮（omem 网页 .btn）：
 * - variant：default 白底描边；primary 深色实心（一页最多一个）；accent 强调色实心（“在这个标签页试试”这类）；
 *   ghost 无框；danger 红字；danger-fill 红底（确认删除）；ok 绿字。
 * - size：md 30px（默认）、sm 26px、xs 22px。
 * - icon 放在文字前；只有图标没有文字时必须给 label（读屏和悬停提示用）。
 * - busy：转圈并禁用，aria-busy 告诉读屏在忙。
 * 宽度不压缩（chrome/AGENTS.md 样式规则），文字太长由外面换行或省略。
 */
const props = withDefaults(
  defineProps<{
    variant?: "default" | "primary" | "accent" | "ghost" | "danger" | "danger-fill" | "ok";
    size?: "md" | "sm" | "xs";
    icon?: IconName;
    /** 只有图标时的名字（aria-label 和 title） */
    label?: string;
    busy?: boolean;
    disabled?: boolean;
    block?: boolean;
    type?: "button" | "submit";
  }>(),
  { variant: "default", size: "md", type: "button" }
);
const iconSize = { md: "md", sm: "sm", xs: "xs" } as const;
</script>

<template>
  <button
    class="ui-btn"
    :class="[`is-${props.variant}`, `is-${props.size}`, { 'is-icon': props.icon && !$slots.default, 'is-block': props.block, 'is-busy': props.busy }]"
    :type="props.type"
    :disabled="props.disabled || props.busy"
    :aria-busy="props.busy || undefined"
    :aria-label="!$slots.default ? props.label : undefined"
    :title="!$slots.default ? props.label : undefined"
  >
    <UiIcon v-if="props.icon" :name="props.icon" :size="iconSize[props.size]" />
    <slot />
  </button>
</template>

<style>
.ui-btn {
  display: inline-flex;
  flex: none;
  gap: 6px;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 11px;
  color: var(--ink);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
  cursor: pointer;
}
.ui-btn:hover:not(:disabled) {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.ui-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ui-btn.is-primary {
  color: var(--bg);
  border-color: var(--ink);
  background: var(--ink);
}
.ui-btn.is-accent {
  color: var(--accent-ink);
  border-color: var(--accent);
  background: var(--accent);
}
.ui-btn.is-danger-fill {
  color: #fff;
  border-color: var(--danger);
  background: var(--danger);
}
.ui-btn.is-primary:hover:not(:disabled),
.ui-btn.is-accent:hover:not(:disabled),
.ui-btn.is-danger-fill:hover:not(:disabled) {
  background-image: none;
  opacity: 0.88;
}
.ui-btn.is-ghost {
  border-color: transparent;
  background: transparent;
}
.ui-btn.is-ghost:hover:not(:disabled) {
  background: var(--hover);
}
.ui-btn.is-danger {
  color: var(--danger);
}
.ui-btn.is-ok {
  color: var(--ok);
}
.ui-btn.is-sm {
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  font-size: 12.5px;
  border-radius: 7px;
}
.ui-btn.is-xs {
  gap: 3px;
  height: 22px;
  padding: 0 6px;
  font-size: 12px;
  border-radius: 6px;
}
.ui-btn.is-icon {
  width: 30px;
  padding: 0;
}
.ui-btn.is-sm.is-icon {
  width: 26px;
}
.ui-btn.is-xs.is-icon {
  width: 22px;
}
.ui-btn.is-block {
  width: 100%;
}
.ui-btn.is-busy::after {
  content: "";
  width: 10px;
  height: 10px;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: ui-spin 0.8s linear infinite;
}
@keyframes ui-spin {
  to {
    transform: rotate(360deg);
  }
}
/* 文字链接样式的按钮（“丢掉这次”“去看”） */
.ui-link {
  padding: 0;
  color: var(--accent);
  font: inherit;
  white-space: nowrap;
  border: 0;
  background: none;
  cursor: pointer;
}
.ui-link:hover {
  text-decoration: underline;
}
.ui-link.is-muted {
  color: var(--muted);
}
.ui-link.is-danger {
  color: var(--danger);
}
</style>

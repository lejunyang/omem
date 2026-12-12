<script setup lang="ts">
import { computed } from "vue";
import UiIcon from "../icons/UiIcon.vue";

/**
 * 提示条：一行或几行说明，五种底色（default 灰、accent 蓝、warn 暖、danger 红、ok 绿）。
 * 出错和要本人处理的（warn、danger）用 role=alert，其余 role=status；live=false 时不带角色（静态说明，不打断读屏）。
 * 动作按钮放 actions 插槽。
 */
const props = withDefaults(defineProps<{ tone?: "default" | "accent" | "warn" | "danger" | "ok"; live?: boolean }>(), { tone: "default", live: true });
const icon = computed(() => (props.tone === "ok" ? "check" : props.tone === "warn" || props.tone === "danger" ? "warn" : "info"));
const role = computed(() => (!props.live ? undefined : props.tone === "warn" || props.tone === "danger" ? "alert" : "status"));
</script>

<template>
  <div class="ui-notice" :class="`is-${props.tone}`" :role="role">
    <UiIcon :name="icon" size="sm" />
    <div class="ui-notice-body">
      <slot />
      <div v-if="$slots.actions" class="ui-notice-acts"><slot name="actions" /></div>
    </div>
  </div>
</template>

<style>
.ui-notice {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  min-width: 0;
  padding: 8px 10px;
  color: var(--ink-2);
  font-size: 12.5px;
  border-radius: 8px;
  background: var(--sunken);
}
.ui-notice > .ui-icon {
  margin-top: 2px;
}
.ui-notice-body {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ui-notice.is-accent {
  color: var(--ink);
  background: var(--accent-soft);
}
.ui-notice.is-accent > .ui-icon {
  color: var(--accent);
}
.ui-notice.is-warn {
  color: var(--ink);
  background: var(--warn-soft);
}
.ui-notice.is-warn > .ui-icon {
  color: var(--warn);
}
.ui-notice.is-danger {
  color: var(--ink);
  background: var(--danger-soft);
}
.ui-notice.is-danger > .ui-icon {
  color: var(--danger);
}
.ui-notice.is-ok {
  color: var(--ink);
  background: var(--ok-soft);
}
.ui-notice.is-ok > .ui-icon {
  color: var(--ok);
}
.ui-notice-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
/* 浮在底部的一句（“已复制”“已删除 · 撤销”） */
.ui-toast {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  max-width: 100%;
  padding: 7px 12px;
  color: var(--bg);
  font-size: 12.5px;
  border-radius: 8px;
  background: var(--ink);
  box-shadow: var(--shadow-lg);
}
.ui-toast .ui-link {
  color: var(--bg);
  text-decoration: underline;
}
</style>

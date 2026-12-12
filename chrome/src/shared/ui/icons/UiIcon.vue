<script setup lang="ts">
import { computed } from "vue";
import { type IconName, ICONS } from "./icons";

// 线性图标。默认只是装饰（aria-hidden）；单独当按钮内容时由按钮写 aria-label，不在图标上写。
const props = withDefaults(defineProps<{ name: IconName; size?: "xs" | "sm" | "md" | "lg" }>(), { size: "md" });
const body = computed(() => ICONS[props.name] ?? "");
</script>

<template>
  <svg class="ui-icon" :class="`is-${size}`" viewBox="0 0 24 24" aria-hidden="true" focusable="false" v-html="body" />
</template>

<style>
.ui-icon {
  flex: none;
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.ui-icon.is-xs {
  width: 12px;
  height: 12px;
}
.ui-icon.is-sm {
  width: 14px;
  height: 14px;
}
.ui-icon.is-lg {
  width: 18px;
  height: 18px;
}
</style>

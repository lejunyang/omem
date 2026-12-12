<script setup lang="ts">
import { computed } from "vue";
import { EXTRA_ICONS, type ExtraIconName } from "./extra-icons";
// 只为带上 .ui-icon 的样式（写在 UiIcon.vue 里）：页面上没用 UiIcon 时也画得对。
import "./UiIcon.vue";

/** 和 UiIcon 同样的画法（类名 ui-icon，样式在 UiIcon.vue），图标取自 extra-icons.ts。 */
const props = withDefaults(defineProps<{ name: ExtraIconName; size?: "xs" | "sm" | "md" | "lg" }>(), { size: "md" });
const body = computed(() => EXTRA_ICONS[props.name]);
</script>

<template>
  <svg class="ui-icon" :class="`is-${size}`" viewBox="0 0 24 24" aria-hidden="true" focusable="false" v-html="body" />
</template>

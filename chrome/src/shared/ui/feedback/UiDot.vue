<script setup lang="ts">
import "../marks.css";

/** 状态点：连上（ok）、出错（danger）、进行中（live，带闪）、有变化（accent）。label 给读屏念；没有就当装饰。 */
withDefaults(defineProps<{ tone?: "default" | "ok" | "warn" | "danger" | "accent" | "ring" | "live"; label?: string }>(), { tone: "default" });
</script>

<template>
  <i class="ui-dot" :class="`is-${tone}`" :role="label ? 'img' : undefined" :aria-label="label" :aria-hidden="label ? undefined : 'true'" />
</template>

<script setup lang="ts">
import "../marks.css";

/** 角标：一小段带底色的字（“已放行”“等你批准”“12 条报错”）。tone 选底色；outline / dashed 是只描边的两种。 */
withDefaults(defineProps<{ tone?: "default" | "ok" | "warn" | "danger" | "accent" | "outline" | "dashed"; size?: "md" | "sm"; mono?: boolean }>(), { tone: "default", size: "md" });
</script>

<template>
  <span class="ui-badge" :class="[`is-${tone}`, `is-${size}`, { 'is-mono': mono }]"><slot /></span>
</template>

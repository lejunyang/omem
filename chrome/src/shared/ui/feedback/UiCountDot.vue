<script setup lang="ts">
import { computed } from "vue";
import "../marks.css";

/** 计数圆点：导航和标题上的数（99 以上写 99+）。label 给读屏念，例如“记下 3 条”；不给就当装饰。 */
const props = withDefaults(defineProps<{ count: number; tone?: "default" | "muted" | "warn" | "danger" | "accent"; label?: string }>(), { tone: "default" });
const text = computed(() => (props.count > 99 ? "99+" : String(props.count)));
</script>

<template>
  <span class="ui-count" :class="`is-${props.tone}`" :role="props.label ? 'img' : undefined" :aria-label="props.label" :aria-hidden="props.label ? undefined : 'true'">{{ text }}</span>
</template>

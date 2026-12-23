<script setup lang="ts">
import { computed } from "vue";
import { tierText, type Row } from "../lib/overview";

/** 这件需求是哪一级，悬停看是谁定的；拿不准和清单里删掉的用虚线。还没看过的不写。 */
const props = defineProps<{ row: Row }>();
const text = computed(() => tierText(props.row.tier));
</script>

<template>
  <span v-if="text" class="badge" :class="{ loose: !row.tier!.label }" :title="row.tier!.label ? `${row.tier!.byLabel}定的` : '在事项页上定'">{{ text }}</span>
</template>

<style scoped>
.loose { border: 1px dashed var(--line-strong); background: none; }
</style>

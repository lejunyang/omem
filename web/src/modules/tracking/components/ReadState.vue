<script setup lang="ts">
import { computed } from "vue";
import { fmtTime } from "../../../store";
import type { Row } from "../lib/overview";

/** 数据截至几点；读不到的写明最后读到是什么时候、为什么。 */
const props = defineProps<{ row: Row }>();
const why = computed(() => props.row.objects.find(o => o.unreadable && !o.follows)?.unreadable?.error);
</script>

<template>
  <span class="read">
    <span v-if="row.unreadable" class="badge warn" :title="why">读不到</span>
    <span v-if="row.request && !row.objects.length">{{ fmtTime(row.request.acceptedAt) }} 受理</span>
    <span v-else>{{ row.readAt ? `${row.unreadable ? "最后读到" : "数据到"} ${fmtTime(row.readAt)}` : row.unreadable ? "从没读到过" : "还没读到" }}</span>
  </span>
</template>

<style scoped>
.read { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; font-size: 12px; color: var(--muted); }
</style>

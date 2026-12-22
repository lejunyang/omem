<script setup lang="ts">
import { computed } from "vue";
import { allows, useSchedules } from "../lib/schedule-access";

// These embedded editors write directly to the schedule and cannot disable individual actions.
// Partial grants still work independently on the task's own row in 定时任务.
const props = defineProps<{ task: "replay" | "asks-backfill" }>();
const { jobs, data, error, loadSchedules } = useSchedules();
const row = computed(() => data.value?.schedules.find(s => s.id === props.task));
const editable = computed(() => row.value && allows(row.value, "canEdit") && allows(row.value, "canConfigure")
  && (props.task !== "replay" || allows(row.value, "canRun")));
</script>

<template>
  <slot v-if="editable" />
  <p v-else-if="jobs && error" class="small" role="alert">{{ error }} <button class="btn sm" @click="loadSchedules">重试</button></p>
  <p v-else-if="row" class="small muted">
    {{ task === "replay" ? "夜间复盘" : "补写问法" }}的可用操作见 <RouterLink to="/settings?tab=schedules">定时任务</RouterLink>。
  </p>
</template>

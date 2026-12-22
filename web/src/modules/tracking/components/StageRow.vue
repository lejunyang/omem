<script setup lang="ts">
import { computed } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { BoardColumn, KnownStage } from "../lib/settings";

/** 一个阶段：现在有几张单子在上面，放在哪一列。 */
const props = defineProps<{ stage: KnownStage; columns: BoardColumn[]; at: number; where?: boolean }>();
const emit = defineEmits<{ place: [to: number] }>();
const options = computed(() => [{ value: -1, label: "没归列" }, ...props.columns.map((c, i) => ({ value: i, label: c.name.trim() || "（还没起名字）" }))]);
</script>

<template>
  <div class="stage">
    <span class="name">{{ stage.label }}<span v-if="where" class="muted"> · {{ [stage.kindLabel, stage.workflow].filter(Boolean).join(" · ") }}</span></span>
    <span class="muted count">{{ stage.count ? `现在 ${stage.count} 张` : "现在没有" }}</span>
    <UiSelect :model-value="at" size="sm" width="150px" :aria-label="`“${stage.label}”放在哪一列`" :options="options" @change="v => emit('place', v)" />
  </div>
</template>

<style scoped>
.stage { display: grid; grid-template-columns: minmax(0, 1fr) auto 150px; align-items: center; gap: 4px 14px; padding: 4px 0; font-size: 13.5px; }
.name { min-width: 0; overflow-wrap: anywhere; }
.count { font-size: 12.5px; white-space: nowrap; }
</style>

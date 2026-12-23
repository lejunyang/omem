<script setup lang="ts">
import { computed } from "vue";
import { dayLabel } from "../lib/work";
import { waitText, type OverviewItem } from "../lib/line-overview";
import { relTime } from "../../../store";
import SignalList from "../../tracking/components/signals/SignalList.vue";
import type { Signal } from "../../tracking/lib/signals";

/** One open item in a shared line's 近况 (components/LineOverview.vue): title, whose, how long without progress, due, whom it waits on. */
const props = defineProps<{ item: OverviewItem; names: Map<string, string>; showOwner: boolean; space: string; signals?: Signal[] }>();
const DAY = 86_400_000;
const due = computed(() => (props.item.dueAt ? Date.parse(props.item.dueAt) : null));
const overdue = computed(() => due.value !== null && due.value < Date.now());
const soon = computed(() => due.value !== null && !overdue.value && due.value <= Date.now() + 3 * DAY);
</script>

<template>
  <div class="it">
    <router-link :to="`/work/${item.id}`" class="itt">{{ item.title }}</router-link>
    <span class="small muted itm">
      <span v-if="showOwner">{{ names.get(item.ownerId) ?? "别人" }}</span>
      <span v-if="overdue" class="late">过了截止 · {{ dayLabel(item.dueAt!) }}</span>
      <span v-else-if="item.dueAt" :class="{ warn: soon }">截止 {{ dayLabel(item.dueAt) }}</span>
      <span v-if="item.stalledDays" class="warn">{{ item.stalledDays }} 天没进展</span>
      <span v-else>{{ relTime(item.lastProgressAt) }}有进展</span>
      <span v-if="item.waitingOn">等 {{ waitText(item, names) }}</span>
      <span v-for="w in item.waitsFor ?? []" :key="w.id">先等「{{ w.title }}」{{ w.days ? `，${w.days} 个工作日了` : "" }}</span>
    </span>
    <SignalList v-if="signals" :signals="signals" :space="space" :item-id="item.id" />
  </div>
</template>

<style scoped>
.it { display: grid; gap: 2px; padding: 7px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.itt { color: var(--ink); font-size: 14px; overflow-wrap: anywhere; justify-self: start; }
.itm { display: flex; flex-wrap: wrap; gap: 0 10px; }
.late { color: var(--danger); }
.warn { color: var(--warn); }
</style>

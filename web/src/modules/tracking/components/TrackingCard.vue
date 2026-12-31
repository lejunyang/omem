<script setup lang="ts">
import { computed } from "vue";
import RequestProgress from "./requests/RequestProgress.vue";
import ReadState from "./ReadState.vue";
import RelatedTickets from "./RelatedTickets.vue";
import RowTier from "./RowTier.vue";
import RowTitle from "./RowTitle.vue";
import SignalList from "./signals/SignalList.vue";
import { alsoIn, blockers, day, dueOf, mainTicket, ownerText, stayed, type Column, type Row } from "../lib/overview";

/** 看板上的一件需求：`column` 是它现在被画在哪一列，只列这一列里的阶段，别的列写在“也在”。 */
const props = defineProps<{ row: Row; space: string; column: string; columns: Column[]; now: number }>();
const here = computed(() => props.row.stages.filter(s => s.column === props.column));
const also = computed(() => alsoIn(props.row, props.column, props.columns));
const dates = computed(() => {
  const due = dueOf(props.row), release = mainTicket(props.row)?.releaseAt;
  return [due && `截止 ${day(due, props.now)}`, release && `计划上线 ${day(release, props.now)}`].filter(Boolean).join(" · ");
});
</script>

<template>
  <article class="tk">
    <RowTitle :row="row" />
    <SignalList :signals="row.signals" :space="space" :item-id="row.item.id" />
    <span class="who">{{ ownerText(row) }}<RowTier :row="row" /></span>
    <RequestProgress v-if="row.request" :item="row.item.id" :request="row.request" :status="row.item.status" />
    <ul v-if="here.length" class="stages">
      <li v-for="s in here" :key="s.id"><strong>{{ s.label }}</strong><span>{{ stayed(s, now) }}</span><span v-if="s.due">计划 {{ day(s.due, now) }}</span></li>
    </ul>
    <span v-if="also" class="also">也在：{{ also }}</span>
    <span v-if="dates" class="dates">{{ dates }}</span>
    <span v-for="b in blockers(row, now)" :key="b" class="blocker">卡点：{{ b }}</span>
    <RelatedTickets :row="row" />
    <ReadState :row="row" />
  </article>
</template>

<style scoped>
.tk { display: grid; gap: 5px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); min-width: 0; }
.who { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; }
.who, .dates { font-size: 12.5px; color: var(--ink-2); overflow-wrap: anywhere; }
.stages { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; font-size: 12.5px; }
.stages li { display: flex; flex-wrap: wrap; gap: 0 8px; min-width: 0; color: var(--ink-2); }
.stages strong { font-weight: 550; color: var(--ink); overflow-wrap: anywhere; }
.also { font-size: 12.5px; color: var(--accent); overflow-wrap: anywhere; }
.blocker { font-size: 12.5px; color: var(--warn); overflow-wrap: anywhere; }
</style>

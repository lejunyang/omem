<script setup lang="ts">
import VirtualList from "../../../ui/VirtualList.vue";
import RequestProgress from "./requests/RequestProgress.vue";
import ReadState from "./ReadState.vue";
import RelatedTickets from "./RelatedTickets.vue";
import RowTier from "./RowTier.vue";
import RowTitle from "./RowTitle.vue";
import SignalList from "./signals/SignalList.vue";
import { blockers, day, dueOf, mainTicket, ownerText, stayed, type Row } from "../lib/overview";

/** 一件一行，同时在几个阶段的都写出来。窄屏一件一段，每格自己带着说明。 */
defineProps<{ rows: Row[]; space: string; now: number }>();
</script>

<template>
  <div class="table card" role="table" aria-label="团队的单子">
    <div class="tr th" role="row">
      <span role="columnheader">需求</span><span role="columnheader">级别</span><span role="columnheader">负责人</span><span role="columnheader">现在在</span><span role="columnheader">截止和上线</span><span role="columnheader">关联的单子</span><span role="columnheader">数据</span>
    </div>
    <VirtualList :items="rows" :item-key="r => r.item.id" :estimate="72" role="rowgroup">
      <template #default="{ item: r }">
        <div class="tr" role="row">
          <span role="cell" class="what"><RowTitle :row="r" /><SignalList :signals="r.signals" :space="space" :item-id="r.item.id" /><span v-for="b in blockers(r, now)" :key="b" class="blocker">卡点：{{ b }}</span></span>
          <span role="cell"><RowTier :row="r" /></span>
          <span role="cell">{{ ownerText(r) }}</span>
          <span role="cell" class="lines"><RequestProgress v-if="r.request" :item="r.item.id" :request="r.request" :status="r.item.status" /><span v-for="s in r.stages" :key="s.id"><strong>{{ s.label }}</strong> <span class="muted">{{ stayed(s, now) }}</span></span></span>
          <span role="cell" class="lines">
            <span v-if="dueOf(r)">截止 {{ day(dueOf(r)!, now) }}</span>
            <span v-if="mainTicket(r)?.releaseAt">上线 {{ day(mainTicket(r)!.releaseAt!, now) }}</span>
          </span>
          <span role="cell"><RelatedTickets :row="r" /></span>
          <span role="cell"><ReadState :row="r" /></span>
        </div>
      </template>
    </VirtualList>
  </div>
</template>

<style scoped>
.table { min-width: 0; overflow: clip; font-size: 13px; }
.tr { display: grid; grid-template-columns: minmax(0, 2.2fr) minmax(0, 0.9fr) minmax(0, 0.8fr) minmax(0, 1.3fr) minmax(0, 0.9fr) minmax(0, 1.7fr) minmax(0, 1.1fr); gap: 6px 16px; padding: 11px 16px; border-top: 1px solid var(--line); }
.tr > span { min-width: 0; overflow-wrap: anywhere; line-height: 1.5; }
.th { padding: 9px 16px; border-top: 0; font-size: 12px; font-weight: 600; color: var(--muted); }
.what, .lines { display: grid; align-content: start; gap: 2px; }
.lines strong { font-weight: 550; }
.lines .muted { white-space: nowrap; }
.blocker { color: var(--warn); }
@media (max-width: 760px) {
  .th, .tr > span:empty { display: none; }
  .tr { grid-template-columns: minmax(0, 1fr); padding: 12px 14px; }
}
</style>

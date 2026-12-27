<script setup lang="ts">
import { computed, ref } from "vue";
import { fmt } from "../../../lib/time";
import VirtualList from "../../../ui/VirtualList.vue";
import { STAGES, type PromotionGroup, type StageRecord } from "../lib/uidesign";

const props = defineProps<{ history: PromotionGroup[]; confirmed: number | null }>();
const all = ref(false);
const entries = computed(() => props.history.flatMap(group => {
  const jobs = group.jobs.length ? group.jobs : [null];
  return jobs.map(job => ({
    job, version: group.version, steps: job?.stages ?? group.stages,
  }));
}));
const shown = computed(() => all.value ? entries.value : entries.value.slice(0, 3));
const label = (r?: StageRecord) => STAGES.find(s => s.stage === r?.stage)?.label;
const date = (at: string) => fmt(at, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
</script>

<template>
  <section class="history" aria-label="转正记录">
    <h3>转正记录</h3>
    <VirtualList :items="shown" :item-key="(entry, i) => entry.job?.runId ?? i" :estimate="36">
      <template #default="{ item: row }">
        <div class="entry small">
          <div class="row wrap">
            <strong>{{ row.version ? `第 ${row.version} 版` : "未记录版本" }}</strong>
            <span v-if="row.job" class="muted">{{ row.job.status }}</span>
            <span v-if="row.version !== confirmed || row.job?.stages">{{ label(row.steps.at(-1)) }}</span>
            <a v-if="row.job?.runId" :href="`#/code/${row.job.runId}`">看交办</a>
            <span v-if="!row.version && row.job" class="muted">暂时无法核对这次交办的版本。</span>
            <span v-else-if="row.version !== confirmed && row.job && !row.job.ended" class="muted">原交办收尾后，才能转正新版。</span>
          </div>
          <details v-if="row.steps.length || row.job?.branch">
            <summary>查看依据</summary>
            <p v-if="row.job?.branch">分支 <code>{{ row.job.branch }}</code></p>
            <p v-for="step in row.steps" :key="step.stage">
              <strong>{{ label(step) }}</strong>
              <span class="muted">{{ date(step.at) }} · {{ step.byName || (step.via === "host" ? "宿主" : "人工确认") }}</span>
              <code v-if="step.commit">{{ step.commit.slice(0, 10) }}</code>
              <span v-if="step.note && step.via === 'person'">{{ step.note }}</span>
              <span v-if="step.check"><code>{{ step.check.command }}</code> {{ step.check.ok ? "通过" : "未通过" }}</span>
            </p>
          </details>
        </div>
      </template>
    </VirtualList>
    <button v-if="entries.length > 3" class="lnk small" type="button" :aria-expanded="all" @click="all = !all">{{ all ? "收起" : `查看全部 ${entries.length} 条` }}</button>
  </section>
</template>

<style scoped>
.history {
  min-width: 0;
  padding-block: 10px;
  border-block: 1px solid var(--line);
}
h3 {
  font-size: 14px;
  font-weight: 650;
  margin: 0 0 4px;
}
.entry, details p {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin: 0;
  padding-block: 4px;
}
.entry > *, details p > * {
  min-width: 0;
  overflow-wrap: anywhere;
}
details[open] {
  flex-basis: 100%;
}
summary {
  cursor: pointer;
  color: var(--accent);
}
</style>

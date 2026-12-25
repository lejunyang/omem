<script setup lang="ts">
/** Under the threshold and the figure to compare with, while they are being changed: how often they would have told of a change in the last 30 days, and the present ones. */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get } from "../../../api";
import type { Metric, ThresholdTrial } from "../lib/metrics";

const props = defineProps<{ metric: Metric; threshold: number; baseline: string }>();
const trial = ref<ThresholdTrial>(), failed = ref("");
let timer: ReturnType<typeof setTimeout> | undefined, seq = 0;
async function load() {
  const n = ++seq;
  if (props.baseline && !Number.isFinite(Number(props.baseline))) return;
  try {
    const r = await get<ThresholdTrial>(`/api/metrics/${encodeURIComponent(props.metric.id)}/trial?threshold=${props.threshold}&baseline=${encodeURIComponent(props.baseline)}`);
    if (n === seq) (trial.value = r, failed.value = "");
  } catch (e) {
    if (n === seq) failed.value = (e as Error).message;
  }
}
watch(() => props.threshold, load, { immediate: true });
watch(() => props.baseline, () => { clearTimeout(timer); timer = setTimeout(load, 300); });
onBeforeUnmount(() => { clearTimeout(timer); seq++; });

const same = computed(() => props.threshold === (props.metric.threshold ?? 0.3) && props.baseline === String(props.metric.baseline ?? ""));
const when = (at: string) => `${Number(at.slice(5, 7))}/${Number(at.slice(8, 10))}${props.metric.schedule === "hourly" ? ` ${at.slice(11, 16)}` : ""}`;
const times = (xs: string[]) => (xs.length ? `${xs.length} 次（${xs.length > 8 ? "最近是 " : ""}${xs.slice(-8).map(when).join("、")}）` : "一次都没有");
</script>

<template>
  <p class="trial small" role="status">
    <span v-if="failed" class="muted">试算没成：{{ failed }}</span>
    <span v-else-if="!trial" class="muted">正在按近 30 天的数试算…</span>
    <span v-else-if="!trial.days" class="muted">近 30 天没有数，试算不了会提醒几次。</span>
    <template v-else>按近 30 天的数（{{ trial.days }} 天有数），{{ same ? "现在这样会提醒" : "改成这样会提醒" }} <strong>{{ times(trial.next) }}</strong><template v-if="!same">，现在是 {{ times(trial.now) }}</template>。</template>
  </p>
</template>

<style scoped>
.trial { margin: 0; color: var(--ink-2); line-height: 1.6; overflow-wrap: anywhere; }
.trial strong { font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; }
</style>

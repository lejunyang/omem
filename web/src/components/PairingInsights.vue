<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MetricItem } from "@omem-ai/plugin-sdk/charts";
import { get } from "../api";
import HelpText from "./HelpText.vue";
import Skeleton from "./Skeleton.vue";
import MetricRow from "./charts/MetricRow.vue";
import ShareChart from "./charts/ShareChart.vue";
import { PAIR_STATES, type PairState } from "../lib/pairing";

/**
 * 数据 → omem 自己 → 回答 → Pair · 帮查 (`GET /api/insights/pairing`, src/insights/pairing.ts; only the
 * owner): rounds with and without the partner, what became of its notes, the extra wait of 查完再发, and
 * its tokens with the rounds that did not report them. Counts side by side, no claim of cause.
 */
type Report = {
  from: string; to: string;
  rounds: { withPair: number; withoutPair: number };
  notes: { total: number; accepted: number; adopted: number; adoptionRate: number | null; states: Record<PairState, { count: number; share: number | null }> };
  hold: { rounds: number; medianMs: number | null; maxMs: number | null };
  usage: { input: number; output: number; cached: number | null; reported: number; missing: number };
  retentionDays: number; note: string;
};
const props = defineProps<{ from: string; to: string }>();
const data = ref<Report | null>(null);
const error = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  error.value = "";
  data.value = null;
  try {
    const r = await get<Report>(`/api/insights/pairing?from=${encodeURIComponent(props.from)}&to=${encodeURIComponent(props.to)}`);
    if (n === seq) data.value = r;
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  }
}
watch(() => [props.from, props.to], load, { immediate: true });

const never = computed(() => !!data.value && !data.value.rounds.withPair && !data.value.notes.total);
const tokens = (n: number) => n >= 10_000 ? { value: String(Math.round(n / 1000) / 10), unit: "万 token" } : { value: n.toLocaleString("zh-CN"), unit: "token" };
/** A wait in seconds while it is short, in minutes after that. */
const dur = (ms: number | null) => ms == null ? { value: "—", unit: "" } : ms < 120_000 ? { value: String(Math.round(ms / 1000)), unit: "秒" } : { value: String(Math.round(ms / 6000) / 10), unit: "分钟" };
const pct = (v: number | null) => v == null ? "—" : String(Math.round(v * 1000) / 10);
const figures = computed<MetricItem[]>(() => {
  const d = data.value;
  if (!d) return [];
  const all = d.rounds.withPair + d.rounds.withoutPair;
  return [
    { label: "跟了帮查的回答", value: d.rounds.withPair, unit: "轮", note: `同期没跟的 ${d.rounds.withoutPair} 轮`, hint: all ? `同期普通回答 ${all} 轮里起过帮查的` : undefined },
    { label: "提醒", value: d.notes.total, unit: "条", note: `收下 ${d.notes.accepted} 条`, hint: "Pair 交上来的全部提醒；收下的是送到或晚到的，干活的已看过和超了上限的不算" },
    { label: "采纳率", value: pct(d.notes.adoptionRate), unit: d.notes.adoptionRate == null ? "" : "%", note: `用上 ${d.notes.adopted} 条`, hint: "干活的打开、引用了，或补答因此改了回答，除以收下的提醒" },
  ];
});
const waitFigures = computed<MetricItem[]>(() => {
  const d = data.value;
  if (!d || !d.hold.rounds) return [];
  return [
    { label: "查完再发的回答", value: d.hold.rounds, unit: "轮" },
    { label: "多等的中位数", ...dur(d.hold.medianMs) },
    { label: "最长多等", ...dur(d.hold.maxMs) },
  ];
});
const usageFigures = computed<MetricItem[]>(() => {
  const d = data.value;
  if (!d) return [];
  const i = tokens(d.usage.input), o = tokens(d.usage.output);
  return [
    { label: "帮查读入", ...i, note: d.usage.cached != null ? `其中缓存 ${tokens(d.usage.cached).value}${tokens(d.usage.cached).unit}` : undefined },
    { label: "帮查写出", ...o },
    { label: "报了用量的", value: d.usage.reported, unit: "轮", note: d.usage.missing ? `有 ${d.usage.missing} 轮没有用量数据，没算成零` : "每轮都报了" },
  ];
});
const share = computed(() => {
  const d = data.value;
  if (!d || !d.notes.total) return null;
  const rows = PAIR_STATES.map((s) => ({ label: s.label, value: d.notes.states[s.key]?.count ?? 0 })).filter((r) => r.value);
  return { labels: rows.map((r) => r.label), values: rows.map((r) => r.value) };
});
</script>

<template>
  <div class="pairing">
    <div class="head">
      <h3>Pair · 帮查</h3>
      <HelpText>回答时另起的便宜模型在旁边查漏看的材料。这里只并排列出数，开了帮查的和没开的问题本来就可能不一样，不能直接说明帮查让回答变好了。</HelpText>
    </div>
    <p v-if="error" role="alert" class="err">这一块没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!data" :rows="3" />
    <div v-else-if="never" class="never">
      <p class="muted small">这段时间还没开过帮查。打开以后，每个问题会多一次便宜模型的短运行，这里会列出它提醒了多少、用上了多少。</p>
      <RouterLink class="btn sm" to="/settings?card=pairing">去设置里打开</RouterLink>
    </div>
    <template v-else>
      <MetricRow :items="figures" />
      <div class="blocks">
        <ShareChart v-if="share" title="提醒的去向" :labels="share.labels" :values="share.values" unit="条" />
        <div class="side">
          <MetricRow v-if="waitFigures.length" :items="waitFigures" title="查完再发多等了多久" />
          <p v-else class="muted small">这段时间没有查完再发的回答，没有多等的时间可算。</p>
          <MetricRow :items="usageFigures" title="帮查自己的用量" />
        </div>
      </div>
      <details class="how">
        <summary>怎么数的</summary>
        <ul>
          <li>{{ data.note }}</li>
          <li v-for="s in PAIR_STATES" :key="s.key">{{ s.label }}：{{ s.hint }}</li>
        </ul>
      </details>
    </template>
  </div>
</template>

<style scoped>
.pairing { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.head { scroll-margin-top: 64px; display: grid; gap: 4px; max-width: 56em; min-width: 0; }
.head h3 { scroll-margin-top: 64px; margin: 0; font-size: 15px; font-weight: 650; }
.err { margin: 0; color: var(--danger); font-size: 13px; }
.never { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.never p { margin: 0; max-width: 40em; }
.blocks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; align-items: start; }
.side { display: grid; gap: 24px; min-width: 0; }
.side > p { margin: 0; }
.how { font-size: 12px; color: var(--muted); }
.how summary { cursor: pointer; width: fit-content; }
.how ul { margin: 8px 0 0; padding-left: 1.3em; }
.how li { margin: 4px 0; max-width: 56em; line-height: 1.6; overflow-wrap: anywhere; }
@media (max-width: 760px) {
  .blocks { grid-template-columns: minmax(0, 1fr); gap: 24px; }
}
</style>

<script setup lang="ts">
/** How long a run took and how much of that was waiting: before it started, and in its API key's minute queue. */
import { computed, onUnmounted, ref, watch } from "vue";
import type { Run, RunEvent } from "../../../api";
import { runTiming, spanText } from "../lib/run-timing";

const props = defineProps<{ run: Run; events: RunEvent[] }>();
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | undefined;
watch(() => props.run.status === "running", (on) => {
  clearInterval(timer);
  now.value = Date.now();
  if (on) timer = setInterval(() => (now.value = Date.now()), 5000);
}, { immediate: true });
onUnmounted(() => clearInterval(timer));

/** Shorter than this says nothing about why a run was slow. */
const WORTH_SAYING = 5000;
const t = computed(() => runTiming(props.run, props.events, now.value));
const share = computed(() => (t.value?.ran ? Math.min(100, Math.round((t.value.queued / t.value.ran) * 100)) : 0));
const rows = computed(() => {
  const v = t.value;
  if (!v) return [];
  return [
    v.before >= WORTH_SAYING ? { label: "开始前等了", value: spanText(v.before) } : null,
    { label: props.run.status === "running" ? "已运行" : "用时", value: spanText(v.ran) },
    v.queued >= WORTH_SAYING ? { label: "其中排队", value: spanText(v.queued), note: `占 ${share.value}%，${v.times} 次`, warn: share.value >= 50, title: "请求按 API key 的每分钟限额排队的时间。同一个 key、同一个模型上的运行一起排。" } : null,
    v.compactions ? { label: "压缩上下文", value: `${v.compactions} 次` } : null,
  ].filter((r) => r !== null) as { label: string; value: string; note?: string; warn?: boolean; title?: string }[];
});
</script>

<template>
  <div v-if="rows.length" class="timing small">
    <span v-for="r in rows" :key="r.label" :title="r.title"><span class="muted">{{ r.label }}</span> <b :class="{ warn: r.warn }">{{ r.value }}</b><span v-if="r.note" class="muted">（{{ r.note }}）</span></span>
    <span v-if="t?.waitingNow" class="now">正在按 API key 的限额排队，已等 {{ spanText(t.waitingNow) }}</span>
  </div>
</template>

<style scoped>
.timing {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: baseline;
}
.timing b {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.timing .warn,
.now {
  color: var(--warn);
}
</style>

<script setup lang="ts">
import { computed } from "vue";
import { DOUBLE_REASON, secondsText, type PairDouble } from "../lib/pairing";

/**
 * 双答 for one round (`output.pairing.double` of the main turn, the second answer `pair-second` and the
 * merge `pair-followup` with `input.pairMerge`; src/loops/chat/pair/pair-doubles.ts `doubleSummary`): how it
 * ended, the merge's five counts, which AI answered second, the wait, and links to the other two runs.
 * `here` says which of the three runs the page is on, so it does not link to itself.
 */
const props = defineProps<{ double: PairDouble; here: "turn" | "second" | "merge"; secondElapsedMs?: number }>();
const head = computed(() => {
  const d = props.double;
  if (d.result === "running") return "还在双答";
  if (d.result === "cancelled") return "停止了";
  if (d.result === "first") return `只发了第一个回答：${d.reason ? DOUBLE_REASON[d.reason] ?? d.reason : "原因没记下"}`;
  const s = d.summary;
  if (!s) return "合成了，没交摘要";
  const differ = s.conflicts + s.oneSided;
  return differ ? `合成了，有 ${differ} 处不一致` : "合成了，两个回答一致";
});
const counts = computed(() => {
  const s = props.double.summary;
  if (!s) return [];
  return [
    { label: "一致", n: s.agreed },
    { label: "只一边有", n: s.oneSided },
    { label: "矛盾", n: s.conflicts },
    { label: "已核对", n: s.resolved },
    { label: "请你定", n: s.unresolved, warn: s.unresolved > 0 },
  ];
});
const ai = computed(() => {
  const a = props.double.secondAI;
  return a ? [a.profile, a.model, a.effort].filter(Boolean).join(" · ") : "";
});
const meta = computed(() => [
  ai.value ? `第二答用 ${ai.value}` : "",
  props.secondElapsedMs ? `第二答用了 ${secondsText(props.secondElapsedMs)}` : "",
  props.double.waitMs ? `一共等了 ${secondsText(props.double.waitMs)}` : "",
].filter(Boolean).join(" · "));
</script>

<template>
  <div class="pair-double">
    <p class="small"><strong>{{ head }}</strong></p>
    <ul v-if="counts.length" class="counts">
      <li v-for="c in counts" :key="c.label" :class="{ warn: c.warn }"><span class="n">{{ c.n }}</span><span class="muted small">{{ c.label }}</span></li>
    </ul>
    <p v-if="meta" class="muted small">{{ meta }}</p>
    <p v-if="(here !== 'second' && double.secondRunId) || (here !== 'merge' && double.mergeRunId)" class="links small">
      <router-link v-if="here !== 'second' && double.secondRunId" :to="`/runs/${double.secondRunId}`">打开第二个回答</router-link>
      <router-link v-if="here !== 'merge' && double.mergeRunId" :to="`/runs/${double.mergeRunId}`">打开合成这一轮</router-link>
    </p>
  </div>
</template>

<style scoped>
.pair-double {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.pair-double p {
  margin: 0;
  overflow-wrap: anywhere;
}
.counts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.counts li {
  display: grid;
  gap: 0;
}
.n {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.warn .n {
  color: var(--warn);
}
.links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
}
</style>

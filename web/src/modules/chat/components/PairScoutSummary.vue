<script setup lang="ts">
import { computed } from "vue";
import { DELIVER_LABEL, PAIR_STATES, secondsText, type PairSummary } from "../lib/pairing";

/**
 * The 帮查 partner's own run (kind `pair-scout`): how its notes ended, by state, from the run's
 * `output.pairing` (src/loops/chat/pair/pair-scout.ts). Which note was which is not given to the page yet; the
 * notes it handed in are among the tool calls below.
 */
const props = defineProps<{ pairing: PairSummary }>();
const rows = computed(() => PAIR_STATES.map((s) => ({ ...s, n: props.pairing.states?.[s.key] ?? 0 })));
const total = computed(() => rows.value.reduce((n, r) => n + r.n, 0));
const max = computed(() => Math.max(1, ...rows.value.map((r) => r.n)));
const meta = computed(() => [
  `${DELIVER_LABEL[props.pairing.deliver] ?? props.pairing.deliver}`,
  props.pairing.elapsedMs ? `查了 ${secondsText(props.pairing.elapsedMs)}` : "",
  props.pairing.deliver === "hold" && props.pairing.holdMs >= 1000 ? `回答多等了 ${secondsText(props.pairing.holdMs)}` : "",
].filter(Boolean).join(" · "));
</script>

<template>
  <div class="pair-sum">
    <p class="muted small">{{ total ? `交了 ${total} 条提醒` : "这一轮没有交提醒" }}<template v-if="meta"> · {{ meta }}</template></p>
    <ul v-if="total" class="states">
      <li v-for="r in rows" :key="r.key" :class="{ zero: !r.n }" :aria-label="`${r.label} ${r.n} 条：${r.hint}`">
        <span class="name">{{ r.label }}</span>
        <span class="bar" aria-hidden="true"><i :style="{ width: `${(r.n / max) * 100}%` }" /></span>
        <span class="n">{{ r.n }}</span>
        <span class="hint muted small">{{ r.hint }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.pair-sum {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.pair-sum > p {
  margin: 0;
}
.states {
  display: grid;
  grid-template-columns: max-content minmax(48px, 160px) 2.5em minmax(0, 1fr);
  align-items: center;
  gap: 6px 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.states li {
  display: contents;
}
.name {
  font-size: 13px;
}
.bar {
  height: 4px;
  border-radius: 2px;
  background: var(--sunken);
  overflow: hidden;
}
.bar i {
  display: block;
  height: 100%;
  background: var(--chart-seq-3);
}
.n {
  font-variant-numeric: tabular-nums;
  text-align: right;
  font-size: 13px;
}
.zero .name,
.zero .n {
  color: var(--muted);
}
.hint {
  min-width: 0;
  overflow-wrap: anywhere;
}
@media (max-width: 760px) {
  .states {
    grid-template-columns: max-content minmax(40px, 1fr) 2.5em;
  }
  .hint {
    display: none;
  }
}
</style>

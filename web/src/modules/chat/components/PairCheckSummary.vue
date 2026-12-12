<script setup lang="ts">
import { computed } from "vue";
import RichText from "../../../ui/RichText.vue";
import { CHECK_ITEMS, CHECK_RESULT, secondsText, type CheckItem, type PairMetaAll } from "../lib/pairing";

/**
 * 交卷检查's own run (kind `pair-check`): the five items of src/loops/chat/roles/pair-checker.md as the checker handed
 * them in, each “否” with its gap, basis and how much it matters, then whether the answer was revised.
 * All from the run's `output.pairing` (src/loops/chat/pair/pair-scout.ts `pairMeta` + `checkElapsedMs`).
 */
const props = defineProps<{ pairing: PairMetaAll & { checkElapsedMs?: number }; space?: string }>();
const items = computed(() => {
  const got = new Map((props.pairing.items ?? []).map((i) => [i.item, i]));
  return CHECK_ITEMS.map((name, i) => ({ n: i + 1, name, row: got.get(i + 1) as CheckItem | undefined }));
});
const head = computed(() => {
  const p = props.pairing;
  if (!p.checked) return p.items?.length ? `清单只交了 ${p.items.length} 项` : "没交清单";
  if (!p.gaps) return "五项都通过";
  return `缺口 ${p.gaps} 处${p.must ? `，其中要紧的 ${p.must} 处` : "，都是轻微的"}`;
});
const meta = computed(() => {
  const p = props.pairing;
  return [
    p.gaps ? (p.checkRevised ? (p.checkChanged ? "补答后改了回答" : "补答看过，没改回答") : p.must ? "还没补答" : "轻微的不触发补答") : "",
    p.checkDeliver === "hold" ? "先拦" : p.checkDeliver === "followup" ? "先发后补" : "",
    p.checkElapsedMs ? `查了 ${secondsText(p.checkElapsedMs)}` : "",
    p.checkDeliver === "hold" && (p.checkHoldMs ?? 0) >= 1000 ? `回答多等了 ${secondsText(p.checkHoldMs!)}` : "",
  ].filter(Boolean).join(" · ");
});
const resultClass = (r?: CheckItem) => !r ? "" : r.result === "no" ? (r.severity === "must" ? "danger" : "warn") : r.result === "yes" ? "ok" : "";
</script>

<template>
  <div class="pair-check">
    <p class="small"><strong>{{ head }}</strong><span v-if="meta" class="muted"> · {{ meta }}</span></p>
    <ol class="items">
      <li v-for="i in items" :key="i.n" :class="{ gap: i.row?.result === 'no' }">
        <span class="no muted small">{{ i.n }}</span>
        <div class="body">
          <div class="line">
            <span class="name">{{ i.name }}</span>
            <span class="badge" :class="resultClass(i.row)">{{ i.row ? CHECK_RESULT[i.row.result] : "没交" }}</span>
            <span v-if="i.row?.result === 'no' && i.row.severity" class="muted small">{{ i.row.severity === "must" ? "要紧" : "轻微" }}</span>
          </div>
          <template v-if="i.row?.result === 'no'">
            <RichText v-if="i.row.gap" class="gap-text small" :text="i.row.gap" :space="space" tag="p" />
            <p v-if="i.row.basis" class="basis muted small">依据：<RichText :text="i.row.basis" :space="space" /></p>
          </template>
        </div>
      </li>
    </ol>
  </div>
</template>

<style scoped>
.pair-check {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.pair-check > p {
  margin: 0;
}
.items {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.items li {
  display: grid;
  grid-template-columns: 1.5em minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
}
.no {
  font-variant-numeric: tabular-nums;
  text-align: right;
  line-height: 22px;
}
.body {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.name {
  font-size: 13px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.gap-text,
.basis {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>

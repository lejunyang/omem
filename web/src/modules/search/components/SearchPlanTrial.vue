<script setup lang="ts">
import { computed } from "vue";
import type { Move, Trial } from "../lib/plan";

/**
 * 一次试算（src/context/search/plan/trial.ts）：拿最近真实的问题改前改后各查一遍，当时打开过、引用过的材料各排第几。
 * 别的成员问的是什么，服务端不给。
 */
const props = defineProps<{ trial: Trial; space?: string }>();
const where = computed(() => `${props.space ? "这个空间里" : ""}${props.trial.everyone ? "" : "你自己"}最近搜过的`);
const waiting = computed(() => {
  const t = props.trial;
  if (t.state === "waiting") return "前面还有别的在试，排着队…";
  if (!t.total) return "在找最近搜过的问题…";
  return t.stage === "order" ? `拿最近搜过的问题在试：${t.done} / ${t.total}` : `变化大的再带上重排比一次：${t.done} / ${t.total}`;
});
const parts = computed(() => {
  const { order, rerank } = props.trial.result ?? {};
  return [
    ...(order ? [{ key: "order", c: order, what: `拿${where.value} ${order.questions} 个问题，改前改后各查了一遍，没带重排。当时打开过或引用过的材料：` }] : []),
    ...(rerank ? [{ key: "rerank", c: rerank, what: order ? `变化大的 ${rerank.questions} 个问题，带上重排又比了一次：` : `改的只有重排，拿${where.value} ${rerank.questions} 个问题带重排各查了一遍。当时打开过或引用过的材料：` }] : []),
  ];
});
const place = (n: number | null) => (n === null ? `${props.trial.depth} 名外` : `第 ${n}`);
const better = (m: Move) => (m.after ?? Infinity) < (m.before ?? Infinity);
</script>

<template>
  <section class="trial" aria-label="试的结果" aria-live="polite">
    <p v-if="trial.error" class="bad">没试成：{{ trial.error }}</p>
    <p v-else-if="!trial.result" class="row muted"><span class="spinner" />{{ waiting }}</p>
    <p v-else-if="!trial.result.enough">{{ where }}、结果也用上了的问题{{ trial.result.questions ? `只有 ${trial.result.questions} 个` : "一个也没有" }}，样本不够，看不出好坏。照样可以存。</p>
    <template v-else>
      <div v-for="p in parts" :key="p.key" class="part">
        <p>{{ p.what }}</p>
        <p class="counts">
          <strong :class="{ good: p.c.better }">{{ p.c.better }} 份更靠前</strong><strong :class="{ bad: p.c.worse }">{{ p.c.worse }} 份更靠后</strong><span>{{ p.c.same }} 份没变</span><span v-if="p.c.missing" class="muted">{{ p.c.missing }} 份两次都没进前 {{ trial.depth }} 名</span>
        </p>
        <ul v-if="p.c.moves.length" class="moves" aria-label="变化最大的几份">
          <li v-for="(m, i) in p.c.moves" :key="i">
            <span class="to" :class="better(m) ? 'good' : 'bad'">{{ place(m.before) }} → {{ place(m.after) }}</span>
            <span class="what">{{ m.title }}<span class="muted">{{ m.kind ? ` · ${m.kind}` : "" }} · {{ m.question ? `问的是“${m.question}”` : "成员问的" }}</span></span>
          </li>
        </ul>
      </div>
      <p v-if="!parts.length && !trial.result.rerankOff">拿{{ where }} {{ trial.result.questions }} 个问题，改前改后各查了一遍，结果没有区别。</p>
      <p v-if="trial.result.rerankOff">这次改的是重排，可重排还没打开，存了也要等打开以后才有区别。</p>
      <p v-if="trial.result.late" class="muted">时间到了，后面的没比完。</p>
      <p v-if="parts.length" class="muted">只看得出当时用上的还在不在前面，看不出新找到的好不好。</p>
    </template>
  </section>
</template>

<style scoped>
.trial { display: grid; gap: 10px; font-size: 13px; line-height: 1.6; }
.trial p { margin: 0; overflow-wrap: anywhere; }
.part { display: grid; gap: 6px; min-width: 0; }
.counts { display: flex; flex-wrap: wrap; gap: 2px 16px; }
.counts strong { font-weight: 600; }
.good { color: var(--ok); }
.bad { color: var(--danger); }
.moves { display: grid; margin: 0; padding: 0; list-style: none; min-width: 0; }
.moves li { display: grid; grid-template-columns: 124px minmax(0, 1fr); gap: 0 12px; padding: 4px 0; border-top: 1px dashed var(--line); }
.to { font-variant-numeric: tabular-nums; white-space: nowrap; }
.what { min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 480px) {
  .moves li { grid-template-columns: minmax(0, 1fr); }
}
</style>

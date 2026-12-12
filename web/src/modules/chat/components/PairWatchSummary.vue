<script setup lang="ts">
import { computed } from "vue";
import RichText from "../../../components/RichText.vue";
import { fmtTime } from "../../../store";
import { pairDisplay, secondsText, type PairLook } from "../lib/pairing";

/**
 * One look of 盯着 (kind `pair-watch`): when it looked and how far the turn had got (`input.lookNo /
 * elapsedMs / toolCalls / signals`), what it concluded, what it suggested and on what grounds, whether
 * the suggestion reached the working turn and what the owner chose. From `output.pairing.look` and
 * `watchElapsedMs` (src/loops/chat/pair/pair-watch.ts).
 */
const props = defineProps<{ input: { lookNo?: number; elapsedMs?: number; toolCalls?: number; signals?: string[] }; pairing: { look?: PairLook; watchElapsedMs?: number } | undefined; space?: string }>();
const look = computed(() => props.pairing?.look);
const L = computed(() => pairDisplay.labels);
const minutes = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 6000) / 10} 分钟` : secondsText(ms);
const when = computed(() => [
  props.input.lookNo ? `第 ${props.input.lookNo} 次看` : "",
  props.input.elapsedMs !== undefined ? `主轮已跑 ${minutes(props.input.elapsedMs)}` : "",
  props.input.toolCalls !== undefined ? `调用了 ${props.input.toolCalls} 次工具` : "",
  look.value?.at ? fmtTime(look.value.at) : "",
].filter(Boolean).join(" · "));
const signals = computed(() => look.value?.signals?.length ? look.value.signals : props.input.signals ?? []);
const verdictClass = computed(() => look.value?.verdict === "ok" ? "ok" : look.value?.verdict === "ask-owner" ? "warn" : look.value?.verdict === "nudge" ? "accent" : "");
const sent = computed(() => {
  const l = look.value;
  if (!l || l.verdict === "ok" || !l.verdict) return "";
  if (l.delivered_at) return `已送到干活的那一轮（${fmtTime(l.delivered_at)}）`;
  if (l.state === "queued") return "已排队，等干活的下一次调用工具时送到";
  return "只记了下来，没有送出";
});
const CHOICE: Record<string, number> = { continue: 0, suggestion: 1, stop: 2 };
const choice = computed(() => {
  const l = look.value;
  if (!l?.ask_id) return "";
  return l.owner_choice ? `你选了“${L.value.watchChoices[CHOICE[l.owner_choice]] ?? l.owner_choice}”` : "问了你，还没选";
});
</script>

<template>
  <div class="pair-watch">
    <p class="muted small">{{ when }}<template v-if="pairing?.watchElapsedMs"> · 看了 {{ secondsText(pairing.watchElapsedMs) }}</template></p>
    <div v-if="signals.length" class="signals">
      <span class="small muted">提前看的原因</span>
      <ul><li v-for="s in signals" :key="s" class="small">{{ s }}</li></ul>
    </div>
    <template v-if="look?.verdict">
      <div class="verdict">
        <span class="badge" :class="verdictClass">{{ L.watchVerdicts[look.verdict] ?? look.verdict }}</span>
        <RichText class="small" :text="look.text" :space="space" />
      </div>
      <dl v-if="look.verdict !== 'ok'" class="facts small">
        <template v-if="look.suggestion"><dt class="muted">建议</dt><dd><RichText :text="look.suggestion" :space="space" /></dd></template>
        <template v-if="look.basis"><dt class="muted">依据</dt><dd><RichText :text="look.basis" :space="space" /></dd></template>
        <template v-if="look.options?.length"><dt class="muted">给你的选项</dt><dd><span v-for="o in look.options" :key="o.label" class="opt"><strong>{{ o.label }}</strong>：{{ o.effect }}</span></dd></template>
        <template v-if="sent"><dt class="muted">送到没有</dt><dd>{{ sent }}</dd></template>
        <template v-if="choice"><dt class="muted">你的选择</dt><dd>{{ choice }}</dd></template>
      </dl>
    </template>
    <p v-else-if="look?.skip_reason" class="small">这一次跳过了：{{ L.watchSkipped[look.skip_reason] ?? look.skip_reason }}</p>
    <p v-else class="muted small">这一次没交结论。</p>
  </div>
</template>

<style scoped>
.pair-watch {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.pair-watch p {
  margin: 0;
}
.signals ul {
  margin: 4px 0 0;
  padding-left: 1.2em;
}
.signals li {
  overflow-wrap: anywhere;
}
.verdict {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.verdict > :last-child {
  min-width: 0;
  overflow-wrap: anywhere;
}
.facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 12px;
  margin: 0;
}
.facts dd {
  margin: 0;
  min-width: 0;
}
.opt {
  display: block;
}
@media (max-width: 760px) {
  .facts {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
  .facts dd {
    margin-bottom: 6px;
  }
}
</style>

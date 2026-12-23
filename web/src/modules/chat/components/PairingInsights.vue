<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MetricItem } from "@omem-ai/plugin-sdk/charts";
import { get } from "../../../api";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";
import ShareChart from "../../../ui/charts/ShareChart.vue";
import { CHECK_ITEMS, DOUBLE_REASON, PAIR_STATES, loadPairDisplay, pairDisplay, type DoubleReason, type PairState, type PairVersion } from "../lib/pairing";

/**
 * 数据 → omem 自己 → 回答 → Pair (`GET /api/insights/pairing`, src/loops/insights/pairing.ts; only the owner):
 * one part per kind. 帮查: rounds with and without it, what became of its notes, the wait of 查完再发.
 * 交卷检查: pass rate, which items had gaps, how often the answer changed. 盯着: looks, verdicts, the
 * owner's choices, skipped looks. 双答: merges, conflicts, what was left to the owner, fallbacks. Every part
 * lists its tokens with the runs that did not report them apart. 改稿: answers looked over, rewritten, and which
 * version was preferred. Counts side by side, no claim of cause.
 */
type Share = { count: number; share: number | null };
type Usage = { input: number; output: number; cached: number | null; reported: number; missing: number };
type Hold = { rounds: number; medianMs: number | null; maxMs: number | null };
type Report = {
  from: string; to: string;
  rounds: { withPair: number; withoutPair: number };
  notes: { total: number; accepted: number; adopted: number; adoptionRate: number | null; states: Record<PairState, Share> };
  hold: Hold;
  usage: Usage;
  checks?: { rounds: number; completed: number; passed: number; passRate: number | null; gaps: number; must: number; mustShare: number | null;
    byItem: Record<string, Share>; revised: number; changed: number; changeRate: number | null; hold: Hold; usage: Usage };
  looks?: { rounds: number; total: number; averagePerRound: number | null; verdicts: Record<string, Share>; nudges: number; askedOwner: number;
    ownerChoices: Record<string, Share>; skipped: { noAI: number; capacity: number; quota: number }; usage: Usage };
  doubles?: { rounds: number; merged: number; mergeRate: number | null; summarized: number; missingSummary: number; conflicted: number; conflictRate: number | null;
    unresolved: number; fallbacks: number; reasons: Record<string, number>; wait: { medianMs: number | null; maxMs: number | null }; usage: { second: Usage; merge: Usage } };
  rewrites?: { checked: number; triggered: number; revised: number; preferred: Record<PairVersion, number>; checkMs: number | null; rewriteMs: number | null };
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
const L = computed(() => pairDisplay.labels);
void loadPairDisplay();

const scoutNever = computed(() => !!data.value && !data.value.rounds.withPair && !data.value.notes.total);
const never = computed(() => !!data.value && scoutNever.value && !data.value.checks?.rounds && !data.value.looks?.rounds && !data.value.doubles?.rounds && !data.value.rewrites?.checked);
const tokens = (n: number) => n >= 10_000 ? { value: String(Math.round(n / 1000) / 10), unit: "万 token" } : { value: n.toLocaleString("zh-CN"), unit: "token" };
/** A wait in seconds while it is short, in minutes after that. */
const dur = (ms: number | null) => ms == null ? { value: "—", unit: "" } : ms < 120_000 ? { value: String(Math.round(ms / 1000)), unit: "秒" } : { value: String(Math.round(ms / 6000) / 10), unit: "分钟" };
const pct = (v: number | null) => v == null ? { value: "—", unit: "" } : { value: String(Math.round(v * 1000) / 10), unit: "%" };
/** Tokens of one kind's runs; the runs without usage are counted apart, never as zero. */
function usageItems(u: Usage, who: string, unit = "次"): MetricItem[] {
  const i = tokens(u.input), o = tokens(u.output);
  return [
    { label: `${who}读入`, ...i, note: u.cached != null ? `其中缓存 ${tokens(u.cached).value}${tokens(u.cached).unit}` : undefined },
    { label: `${who}写出`, ...o },
    { label: "报了用量的", value: u.reported, unit, note: u.missing ? `有 ${u.missing} ${unit}没有用量数据，没算成零` : "都报了" },
  ];
}
function holdItems(h: Hold, what: string): MetricItem[] {
  if (!h.rounds) return [];
  return [{ label: `${what}的回答`, value: h.rounds, unit: "轮" }, { label: "多等的中位数", ...dur(h.medianMs) }, { label: "最长多等", ...dur(h.maxMs) }];
}

// ---- 帮查 ----
const figures = computed<MetricItem[]>(() => {
  const d = data.value;
  if (!d) return [];
  const all = d.rounds.withPair + d.rounds.withoutPair;
  return [
    { label: "跟了帮查的回答", value: d.rounds.withPair, unit: "轮", note: `同期没跟的 ${d.rounds.withoutPair} 轮`, hint: all ? `同期普通回答 ${all} 轮里起过帮查的` : undefined },
    { label: "提醒", value: d.notes.total, unit: "条", note: `收下 ${d.notes.accepted} 条`, hint: "Pair 交上来的全部提醒；收下的是送到或晚到的，干活的已看过和超了上限的不算" },
    { label: "采纳率", ...pct(d.notes.adoptionRate), note: `用上 ${d.notes.adopted} 条`, hint: "干活的打开、引用了，或补答因此改了回答，除以收下的提醒" },
  ];
});
const waitFigures = computed(() => data.value ? holdItems(data.value.hold, "查完再发") : []);
const usageFigures = computed(() => data.value ? usageItems(data.value.usage, "帮查", "轮") : []);
const share = computed(() => {
  const d = data.value;
  if (!d || !d.notes.total) return null;
  const rows = PAIR_STATES.map((s) => ({ label: s.label, value: d.notes.states[s.key]?.count ?? 0 })).filter((r) => r.value);
  return { labels: rows.map((r) => r.label), values: rows.map((r) => r.value) };
});

// ---- 交卷检查 ----
const checks = computed(() => data.value?.checks);
const checkFigures = computed<MetricItem[]>(() => {
  const c = checks.value;
  if (!c) return [];
  return [
    { label: "起过检查的回答", value: c.rounds, unit: "轮", note: `交齐五项的 ${c.completed} 次`, hint: "含失败的检查；通过率只算成功结束、清单五项都在的" },
    { label: "通过率", ...pct(c.passRate), note: `五项都通过 ${c.passed} 次` },
    { label: "缺口", value: c.gaps, unit: "处", note: c.gaps ? `要紧的 ${c.must} 处（${pct(c.mustShare).value}%）` : "没有缺口" },
    { label: "补答后改了回答", ...pct(c.changeRate), note: `补答 ${c.revised} 轮，改了 ${c.changed} 轮` },
  ];
});
const checkShare = computed(() => {
  const c = checks.value;
  if (!c || !c.gaps) return null;
  const rows = CHECK_ITEMS.map((name, i) => ({ label: `${i + 1}. ${name}`, value: c.byItem[String(i + 1)]?.count ?? 0 })).filter((r) => r.value);
  return { labels: rows.map((r) => r.label), values: rows.map((r) => r.value) };
});
const checkWait = computed(() => checks.value ? holdItems(checks.value.hold, L.value.checkHold) : []);
const checkUsage = computed(() => checks.value ? usageItems(checks.value.usage, "检查") : []);

// ---- 盯着 ----
const looks = computed(() => data.value?.looks);
const CHOICES = ["continue", "suggestion", "stop"] as const;
const lookFigures = computed<MetricItem[]>(() => {
  const l = looks.value;
  if (!l) return [];
  const skipped = l.skipped.noAI + l.skipped.capacity + l.skipped.quota;
  const chose = CHOICES.map((c, i) => `${L.value.watchChoices[i]} ${l.ownerChoices[c]?.count ?? 0}`).join("、");
  return [
    { label: "盯过的回答", value: l.rounds, unit: "轮", note: `看了 ${l.total} 次${l.averagePerRound != null ? `，平均每轮 ${Math.round(l.averagePerRound * 10) / 10} 次` : ""}` },
    { label: "送到的建议", value: l.nudges, unit: "条", hint: "确认送到干活的那一轮的，含你选了照建议改的" },
    { label: "问了你", value: l.askedOwner, unit: "次", note: l.askedOwner ? `${chose}，没选 ${l.ownerChoices.unanswered?.count ?? 0}` : undefined },
    { label: "跳过的检查点", value: skipped, unit: "个", note: skipped ? `没有合适 AI ${l.skipped.noAI} · 名额满 ${l.skipped.capacity} · 额度不足 ${l.skipped.quota}` : undefined },
  ];
});
const lookShare = computed(() => {
  const l = looks.value;
  if (!l) return null;
  const rows = ["ok", "nudge", "ask-owner"].map((v) => ({ label: L.value.watchVerdicts[v] ?? v, value: l.verdicts[v]?.count ?? 0 })).filter((r) => r.value);
  return rows.length ? { labels: rows.map((r) => r.label), values: rows.map((r) => r.value) } : null;
});
const lookUsage = computed(() => looks.value ? usageItems(looks.value.usage, "盯着") : []);

// ---- 双答 ----
const doubles = computed(() => data.value?.doubles);
const doubleFigures = computed<MetricItem[]>(() => {
  const d = doubles.value;
  if (!d) return [];
  return [
    { label: "点名双答", value: d.rounds, unit: "轮", note: `合成 ${d.merged} 轮` },
    { label: "合成比例", ...pct(d.mergeRate), hint: "分母含退回第一答和停止的" },
    { label: "有矛盾的", ...pct(d.conflictRate), note: `${d.conflicted} 轮${d.missingSummary ? `；没交摘要 ${d.missingSummary} 轮` : ""}`, hint: "只算合成成功、交了摘要的" },
    { label: "留给你定", value: d.unresolved, unit: "处" },
  ];
});
const doubleFallback = computed(() => {
  const d = doubles.value;
  if (!d || !d.fallbacks) return null;
  const rows = Object.entries(d.reasons).map(([k, v]) => ({ label: DOUBLE_REASON[k as DoubleReason] ?? k, value: v })).filter((r) => r.value);
  return rows.length ? { labels: rows.map((r) => r.label), values: rows.map((r) => r.value) } : null;
});
const doubleWait = computed<MetricItem[]>(() => {
  const d = doubles.value;
  if (!d || d.wait.medianMs == null) return [];
  return [{ label: "等待的中位数", ...dur(d.wait.medianMs) }, { label: "最长等待", ...dur(d.wait.maxMs) }];
});
const secondUsage = computed(() => doubles.value ? usageItems(doubles.value.usage.second, "第二答") : []);
const mergeUsage = computed(() => doubles.value ? usageItems(doubles.value.usage.merge, "合成") : []);

// ---- 改稿 ----
const rewrites = computed(() => data.value?.rewrites);
const rewriteFigures = computed<MetricItem[]>(() => {
  const r = rewrites.value;
  if (!r) return [];
  const { revised, original } = r.preferred;
  return [
    { label: "查过写法的回答", value: r.checked, unit: "条", note: r.checkMs == null ? undefined : `没问题的平均多等 ${Math.round(r.checkMs / 100) / 10} 秒` },
    { label: "触发改写", value: r.triggered, unit: "条", note: `占 ${pct(r.checked ? r.triggered / r.checked : null).value}%` },
    { label: "改成了", value: r.revised, unit: "条", note: r.rewriteMs == null ? undefined : `新版平均 ${dur(r.rewriteMs).value} ${dur(r.rewriteMs).unit}后发出`, hint: "没改成的用了原回答：多出了没有来历的数字或链接、和原来几乎一样、到点没写完，或者中途停了" },
    { label: "你选了新版", value: revised, unit: "条", note: `选原来的 ${original} 条，没选 ${r.revised - revised - original} 条` },
  ];
});
</script>

<template>
  <div class="pairing">
    <div class="head">
      <h3>Pair</h3>
      <HelpText>帮查、交卷检查、盯着、双答和改稿各一块。这里只并排列出数，开了 Pair 的和没开的问题本来就可能不一样，不能直接说明 Pair 让回答变好了。</HelpText>
    </div>
    <p v-if="error" role="alert" class="err">这一块没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!data" :rows="3" />
    <div v-else-if="never" class="never">
      <p class="muted small">这段时间还没开过 Pair。打开以后，这里会列出它提醒了多少、复核出多少缺口、看了几次进展、双答合成了几轮、改写了几条回答。</p>
      <RouterLink class="btn sm" to="/settings?card=pairing">去设置里打开</RouterLink>
    </div>
    <template v-else>
      <section class="part">
        <h4>{{ L.scout }}</h4>
        <p v-if="scoutNever" class="muted small">这段时间没开过帮查。</p>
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
        </template>
      </section>

      <section v-if="checks" class="part">
        <h4>交卷{{ L.check }}</h4>
        <p v-if="!checks.rounds" class="muted small">这段时间没起过交卷检查。</p>
        <template v-else>
          <MetricRow :items="checkFigures" />
          <div class="blocks">
            <ShareChart v-if="checkShare" title="缺口出在哪一项" :labels="checkShare.labels" :values="checkShare.values" unit="处" />
            <p v-else class="muted small">留存的清单里没有缺口。</p>
            <div class="side">
              <MetricRow v-if="checkWait.length" :items="checkWait" :title="`${L.checkHold}多等了多久`" />
              <MetricRow :items="checkUsage" title="检查自己的用量" />
            </div>
          </div>
        </template>
      </section>

      <section v-if="looks" class="part">
        <h4>{{ L.watch }}</h4>
        <p v-if="!looks.rounds && !(looks.skipped.noAI + looks.skipped.capacity + looks.skipped.quota)" class="muted small">这段时间没有回答被盯过。</p>
        <template v-else>
          <MetricRow :items="lookFigures" />
          <div class="blocks">
            <ShareChart v-if="lookShare" title="看完的结论" :labels="lookShare.labels" :values="lookShare.values" unit="次" />
            <p v-else class="muted small">留存的记录里没有交了结论的看。</p>
            <div class="side">
              <MetricRow :items="lookUsage" title="盯着自己的用量" />
            </div>
          </div>
        </template>
      </section>

      <section v-if="doubles" class="part">
        <h4>{{ L.double }}</h4>
        <p v-if="!doubles.rounds" class="muted small">这段时间没有点名过双答。</p>
        <template v-else>
          <MetricRow :items="doubleFigures" />
          <div class="blocks">
            <ShareChart v-if="doubleFallback" title="退回第一个回答的原因" :labels="doubleFallback.labels" :values="doubleFallback.values" unit="轮" />
            <p v-else class="muted small">没有退回第一个回答的。</p>
            <div class="side">
              <MetricRow v-if="doubleWait.length" :items="doubleWait" title="双答多等了多久" />
              <MetricRow :items="secondUsage" title="第二答的用量" />
              <MetricRow :items="mergeUsage" title="合成的用量" />
            </div>
          </div>
        </template>
      </section>

      <section v-if="rewrites" class="part">
        <h4>{{ L.rewrite }}</h4>
        <p v-if="!rewrites.checked" class="muted small">这段时间没开过改稿。</p>
        <MetricRow v-else :items="rewriteFigures" />
      </section>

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
.part { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-top: 14px; border-top: 1px solid var(--line); }
.part h4 { scroll-margin-top: 64px; margin: 0; font-size: 14px; font-weight: 600; color: var(--ink-2); }
.part > p { margin: 0; }
.err { margin: 0; color: var(--danger); font-size: 13px; }
.never { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.never p { margin: 0; max-width: 40em; }
.blocks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; align-items: start; }
.blocks > p { margin: 0; }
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

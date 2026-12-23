<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MetricItem } from "@omem-ai/plugin-sdk/charts";
import { get } from "../../../api";
import { fromWallDate } from "../../../lib/time";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";

/**
 * 数据 → omem 自己 → 回答 → 发出前检查（GET /api/insights/output-checks，只有本人看得到）：按写到哪和哪份模板，
 * 查了多少、没过多少、退回后改好多少、平均多等多久。接口只按“近几天”数，页面选的一段从开始那天算到今天，最多 90 天。
 */
type Row = { output: string; label: string; template: string; templateName: string; checked: number; failed: number; returned: number; fixed: number; original: number; lost: number; ms: number };
const props = defineProps<{ from: string }>();
const days = computed(() => Math.min(90, Math.max(1, Math.ceil((Date.now() - fromWallDate(new Date(`${props.from}T00:00:00`)).getTime()) / 86400_000))));
const rows = ref<Row[] | null>(null);
const error = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  error.value = "";
  rows.value = null;
  try {
    const r = await get<{ rows: Row[] }>(`/api/insights/output-checks?days=${days.value}`);
    if (n === seq) rows.value = r.rows;
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  }
}
watch(days, load, { immediate: true });

const secs = (ms: number) => (ms / 1000).toFixed(ms < 9950 ? 1 : 0);
const pct = (part: number, all: number) => `${Math.round((part / all) * 100)}%`;
const COLUMNS: { label: string; value: (r: Row) => string; share?: (r: Row) => string }[] = [
  { label: "查了", value: (r) => String(r.checked) },
  { label: "没过", value: (r) => String(r.failed), share: (r) => (r.failed ? pct(r.failed, r.checked) : "") },
  { label: "退回改", value: (r) => String(r.returned) },
  { label: "改好了", value: (r) => String(r.fixed) },
  { label: "平均多等", value: (r) => `${secs(r.ms)} 秒` },
];
const sum = (key: "checked" | "failed" | "returned" | "fixed" | "original" | "lost") => rows.value!.reduce((n, r) => n + r[key], 0);
const figures = computed((): MetricItem[] => {
  if (!rows.value?.length) return [];
  const checked = sum("checked"), failed = sum("failed"), returned = sum("returned"), fixed = sum("fixed");
  return [
    { label: "查过", value: checked, unit: "处" },
    { label: "没过", value: failed, unit: "处", note: `占 ${pct(failed, checked)}` },
    { label: "退回改", value: returned, unit: "处" },
    { label: "改后都过了", value: fixed, unit: "处", note: returned ? `占退回的 ${pct(fixed, returned)}` : undefined },
    { label: "平均多等", value: secs(rows.value.reduce((n, r) => n + r.ms * r.checked, 0) / checked), unit: "秒", hint: "没问题的只多等查一遍的时间，退回改的算到写出去为止" },
  ];
});
/** 退回以后没用上改后那版的，按结果说一句。 */
const rest = computed(() => (rows.value?.length ? [sum("original") && `${sum("original")} 处用了原来的`, sum("lost") && `${sum("lost")} 处没写出去`].filter(Boolean).join("，") : ""));
</script>

<template>
  <div class="checks">
    <div class="head">
      <h3>发出前检查</h3>
      <HelpText>近 {{ days }} 天，写给人看的文字发出去之前照模板查写法的结果。改好了，是退回改过、再查一遍都过了的。没过的比例一直很高，多半是问法不对：到编辑页的“试一试”拿几段好的和坏的比一比。记录只留 90 天。</HelpText>
    </div>
    <p v-if="error" role="alert" class="err">这一块没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!rows" :rows="3" />
    <div v-else-if="!rows.length" class="never">
      <p class="muted small">近 {{ days }} 天没有查过。把一份模板的“没过怎么办”改成“只记下来”或“退回改一次”，用到它的消息和文档发出去之前就会查。</p>
      <RouterLink class="btn sm" to="/agents?tab=answers">去改模板</RouterLink>
    </div>
    <template v-else>
      <MetricRow :items="figures" even />
      <div class="table-scroll" tabindex="0" aria-label="按写到哪和模板分开的检查结果">
        <table>
          <thead><tr><th scope="col">写到哪 · 按哪份</th><th v-for="c in COLUMNS" :key="c.label" scope="col">{{ c.label }}</th></tr></thead>
          <tbody>
            <tr v-for="r in rows" :key="`${r.output}:${r.template}`">
              <th scope="row">{{ r.label }} <span class="muted">· {{ r.templateName }}</span></th>
              <td v-for="c in COLUMNS" :key="c.label" :class="{ zero: c.value(r) === '0' }">{{ c.value(r) }}<span v-if="c.share?.(r)" class="muted share">{{ c.share(r) }}</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="rest" class="muted small rest">退回的里面，{{ rest }}。</p>
    </template>
  </div>
</template>

<style scoped>
.checks { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; min-width: 0; }
.head h3 { margin: 0; font-size: 15px; font-weight: 650; }
.err { margin: 0; color: var(--danger); font-size: 13px; }
.rest { margin: -8px 0 0; }
.never { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.never p { margin: 0; max-width: 40em; }
.table-scroll { overflow-x: auto; min-width: 0; max-width: 100%; }
table { border-collapse: collapse; width: 100%; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 6px; text-align: right; white-space: nowrap; }
th:first-child { text-align: left; white-space: normal; overflow-wrap: anywhere; }
thead th { font-weight: 500; color: var(--muted); }
tbody th { font-weight: normal; }
td.zero { color: var(--muted); }
.share { display: inline-block; min-width: 3em; }
@media (max-width: 760px) {
  th, td { padding: 6px 3px; }
  thead th:not(:first-child) { white-space: normal; line-height: 1.3; }
}
</style>

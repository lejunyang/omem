<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get } from "../../../api";
import { useUsage } from "../lib/usage";
import { bilingual as t } from "../../../lib/bilingual";
import { dayKey, fromWallDate } from "../../../lib/time";
import MetricRow from "../../../ui/charts/MetricRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import VirtualList from "../../../ui/VirtualList.vue";

const route = useRoute(), router = useRouter();
const { scope, canViewAll, from, to, report, error, retry } = useUsage(route, get);
const scopes = [{ value: "self", label: t("我的用量", "My usage") }, { value: "all", label: t("所有成员", "All members") }];
const columns = [
  ["runs", t("运行次数", "Runs")], ["reportedRuns", t("已上报次数", "Runs reporting tokens")],
  ["inputTokens", t("输入 Token", "Input tokens")], ["outputTokens", t("输出 Token", "Output tokens")],
  ["totalTokens", t("总 Token", "Total tokens")],
] as const;
const number = (n: number | null) => n === null ? t("未上报", "Unreported") : n.toLocaleString();
const totals = computed(() => report.value ? columns.map(([key, label]) => ({ label, value: number(report.value!.totals[key]) })) : []);
const groups = computed(() => {
  const r = report.value;
  if (!r) return [];
  return [
    ...(scope.value === "all" ? [{ title: t("成员", "Member"), rows: (r.members ?? []).map(row => ({ ...row, label: row.name })) }] : []),
    // model-id-ok: use only the aggregate's display name. Never look up model details from this page.
    { title: t("模型", "Model"), rows: r.models.map(({ model, ...row }) => ({ ...row, label: !model || /^(?:ep-|\d+$)/.test(model) ? t("未命名模型", "Unnamed model") : model })) },
    { title: t("日期", "Date"), rows: r.daily.map(row => ({ ...row, label: row.day })) },
  ];
});
const dateValue = (day?: string) => day ? fromWallDate(new Date(day + "T12:00:00")).toISOString() : null;
function select(next: string, start = from.value, end = to.value) {
  void router.replace({ query: { tab: "usage", scope: next, from: start || undefined, to: end || undefined } });
}
function changeDate(key: "from" | "to", value: string | null) {
  if (!value) return;
  select(scope.value, key === "from" ? dayKey(value) : from.value || report.value?.from,
    key === "to" ? dayKey(value) : to.value || report.value?.to);
}
watch([() => route.query.scope, canViewAll], ([asked, allowed]) => {
  if (asked === "all" && !allowed) select("self");
}, { immediate: true });
</script>

<template>
  <section class="usage stack">
    <div class="row wrap">
      <UiSegmented v-if="canViewAll" :model-value="scope" :options="scopes" :aria-label="t('统计范围', 'Usage scope')" @change="select" />
      <strong v-else>{{ scopes[0].label }}</strong>
      <span class="spacer" />
      <button class="btn ghost sm" type="button" @click="select(scope, '', '')">{{ t("最近 30 天", "Last 30 days") }}</button>
      <div class="row wrap dates">
        <UiDateTime date-only :model-value="dateValue(from || report?.from)" :clearable="false" :placeholder="t('开始日期', 'Start date')" :aria-label="t('开始日期', 'Start date')" @update:model-value="changeDate('from', $event)" />
        <span class="muted">–</span>
        <UiDateTime date-only :model-value="dateValue(to || report?.to)" :clearable="false" :placeholder="t('结束日期', 'End date')" :aria-label="t('结束日期', 'End date')" @update:model-value="changeDate('to', $event)" />
      </div>
    </div>
    <p v-if="error" role="alert">{{ error }} <button class="btn sm" @click="retry++">{{ t("重试", "Retry") }}</button></p>
    <Skeleton v-else-if="!report" :rows="6" />
    <template v-else>
      <p class="muted small">{{ report.from }} – {{ report.to }} · {{ report.timezone }}
        <template v-if="scope === 'all'"> · {{ t("仅显示汇总，不提供成员的运行明细。", "Only totals are available. Individual runs are private.") }}</template>
      </p>
      <MetricRow :items="totals" even />
      <p v-if="!report.totals.runs" class="muted">{{ t("这段时间没有运行记录。", "No runs in this period.") }}</p>
      <section v-for="group in groups" :key="group.title" class="breakdown">
        <h2>{{ group.title }}</h2>
        <p v-if="!group.rows.length" class="muted small">{{ t("暂无数据", "No data") }}</p>
        <div v-else role="table" :aria-label="group.title">
          <div class="line heading" role="row">
            <span role="columnheader">{{ group.title }}</span>
            <span v-for="[key, label] in columns" :key="key" role="columnheader">{{ label }}</span>
          </div>
          <VirtualList :items="group.rows" :item-key="(_, i) => i" :estimate="42">
            <template #default="{ item }">
              <div role="row" class="line">
                <strong role="rowheader">{{ item.label }}</strong>
                <span v-for="[key, label] in columns" :key="key" role="cell" :class="{ muted: item[key] === null }">
                  <small>{{ label }}</small>{{ number(item[key]) }}
                </span>
              </div>
            </template>
          </VirtualList>
        </div>
      </section>
    </template>
  </section>
</template>

<style scoped>
.usage { gap: 20px; --chart-surface: var(--bg); }
.breakdown { min-width: 0; }
.dates .ui-dt { width: auto; }
h2 { font-size: 16px; margin: 0 0 8px; }
.line { display: grid; grid-template-columns: minmax(0, 1.6fr) repeat(5, minmax(0, 1fr)); gap: 12px; align-items: baseline; padding: 10px 0; font-size: 13px; border-bottom: 1px solid var(--line); font-variant-numeric: tabular-nums; text-align: right; }
.line > * { min-width: 0; overflow-wrap: anywhere; }
.line > :first-child { text-align: left; }
.heading, small { color: var(--muted); font-size: 12px; }
small { display: none; }
@media (max-width: 760px) {
  .line { grid-template-columns: repeat(3, minmax(0, 1fr)); text-align: left; gap: 6px 10px; }
  .line strong { grid-column: 1 / -1; }
  .heading { display: none; }
  small { display: block; }
  .dates { gap: 4px; }
}
</style>

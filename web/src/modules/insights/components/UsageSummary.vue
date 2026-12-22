<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get } from "../../../api";
import { state } from "../../../store";
import { useUsage, type UsageMember } from "../lib/usage";
import { bilingual as t } from "../../../lib/bilingual";
import { dayKey, fromWallDate } from "../../../lib/time";
import MetricRow from "../../../ui/charts/MetricRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

const route = useRoute(), router = useRouter();
const { scope, canViewAll, canViewMembers, from, to, space, role, report, error, retry } = useUsage(route, get);
const scopes = [{ value: "self", label: t("我的用量", "My usage") }, { value: "all", label: t("所有成员", "All members") }];
const spaces = computed(() => [
  { value: "", label: t("不限空间", "All spaces") },
  ...state.spaces.map(({ id, name }) => ({ value: id, label: name, hint: id })),
]);
const roleDraft = ref(role.value);
watch([scope, role], () => { roleDraft.value = role.value; });

const columns = [
  ["runs", t("运行次数", "Runs")], ["reportedRuns", t("已上报次数", "Runs reporting tokens")],
  ["inputTokens", t("输入 Token", "Input tokens")], ["outputTokens", t("输出 Token", "Output tokens")],
  ["totalTokens", t("总 Token", "Total tokens")],
] as const;
const memberColumns = [
  ["manualRootAsks", t("手动提问", "Manual asks")], ["activeDays", t("活跃天数", "Active days")],
] as const;
const number = (n?: number | null) => n == null ? t("未上报", "Unreported") : n.toLocaleString();
const totals = computed(() => report.value ? columns.map(([key, label]) => ({ label, value: number(report.value!.totals[key]) })) : []);
const activity = computed(() => report.value?.activity);
const participation = computed(() => report.value?.participation);
const accountMetrics = computed(() => {
  const a = activity.value;
  return a ? [
    { label: t("有运行的账号", "Accounts with runs"), value: number(a.membersWithRuns) },
    { label: t("活跃账号", "Active accounts"), value: number(a.activeMembers) },
    { label: t("手动提问", "Manual asks"), value: number(a.manualRootAsks) },
    { label: t("已完成运行", "Completed runs"), value: number(a.completedRuns) },
    { label: t("失败运行", "Failed runs"), value: number(a.failedRuns) },
  ] : [];
});
const participantMetrics = computed(() => {
  const p = participation.value;
  return p ? [
    { label: t("参与者（去重）", "Distinct participants"), value: number(p.distinctParticipants) },
    { label: t("成员", "Members"), value: number(p.members) },
    { label: t("访客", "Guests"), value: number(p.guests) },
    { label: t(`活跃至少 ${p.regularMinDays ?? 3} 天的身份`, `Active on ≥ ${p.regularMinDays ?? 3} days`), value: number(p.regularActiveIdentities) },
  ] : [];
});
function timing(minutes: number | null, samples: number) {
  const median = minutes == null ? t("暂无耗时", "No timing data") : t(`${number(minutes)} 分钟`, `${number(minutes)} min`);
  return t(`${median}（计时 ${number(samples)} 次）`, `${median} (${number(samples)} timed)`);
}
type Group = {
  title: string; rows: (Omit<UsageMember, "name"> & { label: string })[];
  columns: readonly (typeof columns[number] | typeof memberColumns[number])[];
};
const groups = computed<Group[]>(() => {
  const r = report.value;
  if (!r) return [];
  const members = scope.value === "all" ? r.members ?? [] : [];
  const extras = memberColumns.filter(([key]) => members.some(row => row[key] !== undefined));
  return [
    ...(scope.value === "all" && r.members ? [{ title: t("成员", "Member"), columns: [...columns, ...extras], rows: members.map(row => ({ ...row, label: row.name })) }] : []),
    ...(r.scenes ? [{ title: t("场景", "Scene"), columns, rows: r.scenes.map(row => ({ ...row, label: row.scene })) }] : []),
    // model-id-ok: use only the aggregate's display name. Never look up model details from this page.
    { title: t("模型", "Model"), columns, rows: r.models.map(({ model, ...row }) => ({ ...row, label: !model || /^(?:ep-|\d+$)/.test(model) ? t("未命名模型", "Unnamed model") : model })) },
    { title: t("日期", "Date"), columns, rows: r.daily.map(row => ({ ...row, label: row.day })) },
  ];
});
const dateValue = (day?: string) => day ? fromWallDate(new Date(day + "T12:00:00")).toISOString() : null;
function select(next: string, changes: Partial<Record<"from" | "to" | "space" | "role", string>> = {}) {
  const q = { from: from.value, to: to.value, space: space.value, role: role.value, ...changes };
  void router.replace({ query: { tab: "usage", scope: next, from: q.from || undefined, to: q.to || undefined,
    space: q.space || undefined, role: next === "all" && q.role || undefined } });
}
function clearFilters() {
  roleDraft.value = "";
  select(scope.value, { space: "", role: "" });
}
function changeDate(key: "from" | "to", value: string | null) {
  if (!value) return;
  select(scope.value, {
    from: key === "from" ? dayKey(value) : from.value || report.value?.from,
    to: key === "to" ? dayKey(value) : to.value || report.value?.to,
  });
}
watch([() => route.query.scope, () => route.query.role, scope], ([asked, filter, current]) => {
  if (current === "self" && (asked === "all" || filter !== undefined)) select("self");
}, { immediate: true });
</script>

<template>
  <section class="usage stack">
    <div class="row wrap">
      <UiSegmented v-if="canViewAll" :model-value="scope" :options="scopes" :aria-label="t('统计范围', 'Usage scope')" @change="select" />
      <strong v-else>{{ scopes[0].label }}</strong>
      <span class="spacer" />
      <button class="btn ghost sm" type="button" @click="select(scope, { from: '', to: '' })">{{ t("最近 30 天", "Last 30 days") }}</button>
      <div class="row wrap dates">
        <UiDateTime date-only :model-value="dateValue(from || report?.from)" :clearable="false" :placeholder="t('开始日期', 'Start date')" :aria-label="t('开始日期', 'Start date')" @update:model-value="changeDate('from', $event)" />
        <span class="muted">–</span>
        <UiDateTime date-only :model-value="dateValue(to || report?.to)" :clearable="false" :placeholder="t('结束日期', 'End date')" :aria-label="t('结束日期', 'End date')" @update:model-value="changeDate('to', $event)" />
      </div>
    </div>
    <div class="row wrap">
      <UiSelect :model-value="space" :options="spaces" :aria-label="t('空间', 'Space')" width="min(100%, 13rem)"
        :placeholder="t('空间不可用', 'Space unavailable')" @change="select(scope, { space: $event })" />
      <form v-if="scope === 'all' && canViewMembers" class="row role-filter" @submit.prevent="select(scope, { role: roleDraft.trim() })">
        <input v-model="roleDraft" class="input" :aria-label="t('当前角色', 'Current role')" :placeholder="t('当前角色名称或 ID', 'Current role name or ID')" />
        <button class="btn" type="submit" :disabled="roleDraft.trim() === role">{{ t("应用", "Apply") }}</button>
      </form>
      <button v-if="space || role || roleDraft" class="btn ghost sm" type="button" @click="clearFilters">{{ t("清除筛选", "Clear filters") }}</button>
      <span v-if="scope === 'all' && canViewMembers" class="muted small">{{ t("按受益账号的当前角色筛选。角色可跨空间。", "Filters use the account’s current role, which can span spaces.") }}</span>
    </div>
    <p v-if="error" role="alert">{{ error }} <button class="btn sm" @click="retry++">{{ t("重试", "Retry") }}</button></p>
    <Skeleton v-else-if="!report" :rows="6" />
    <template v-else>
      <p class="muted small">{{ report.from }} – {{ report.to }} · {{ report.timezone }}
        <template v-if="scope === 'all'"> · {{ t("仅显示汇总。", "Totals only.") }}</template>
      </p>
      <MetricRow :items="totals" even />
      <p v-if="!report.totals.runs" class="muted">{{ t("当前范围内没有运行记录。", "No runs match this selection.") }}</p>
      <section v-if="activity" class="stack">
        <h2>{{ t("受益账号活动", "Beneficiary accounts") }}</h2>
        <MetricRow :items="accountMetrics" even />
        <p class="small">
          {{ t("已完成运行", "Completed runs") }} {{ timing(activity.medianAgentMinutes, activity.timedCompletedRuns) }} ·
          {{ t("手动提问", "Manual asks") }} {{ timing(activity.medianManualAskMinutes, activity.timedManualAsks) }}
        </p>
        <p class="muted small">{{ t("中位数只计 Agent 自身耗时，不代表节省的人工时间。", "Medians measure the Agent’s own runtime. They do not estimate human time saved.") }}</p>
      </section>
      <section v-if="participation" class="stack">
        <h2>{{ t("参与者", "Participants") }}</h2>
        <p class="muted small">{{ t("按实际提问或主动发起的成员和访客去重，可能与受益账号不同。“有人找你”这类群消息协助只计触发次数，不算成员主动使用。", "Members and guests who asked or initiated a run may differ from the beneficiary accounts. Passive mention triggers count as events, not as active participants.") }}</p>
        <MetricRow :items="participantMetrics" even />
        <p class="small">
          {{ t("手动触发", "Manual triggers") }} {{ number(participation.manualTriggerRuns) }} ·
          {{ t("请求", "Requests") }} {{ number(participation.requestRuns) }} ·
          {{ t("机器人运行", "Bot runs") }} {{ number(participation.botRuns) }} ·
          {{ t("群消息协助触发", "Passive mention triggers") }} {{ number(participation.mentionRuns) }}
        </p>
        <p class="muted small">
          {{ t("未识别发起人的运行", "Runs without an identified initiator") }} {{ number(participation.unidentifiedRuns) }} ·
          {{ t("未匹配的称呼", "Unresolved name labels") }} {{ number(participation.unresolvedNameLabels) }}
        </p>
      </section>
      <section v-for="group in groups" :key="group.title" class="breakdown">
        <h2>{{ group.title }}</h2>
        <p v-if="!group.rows.length" class="muted small">{{ t("暂无数据", "No data") }}</p>
        <div v-else role="table" :aria-label="group.title" :style="{ '--columns': group.columns.length }">
          <div class="line heading" role="row">
            <span role="columnheader">{{ group.title }}</span>
            <span v-for="[key, label] in group.columns" :key="key" role="columnheader">{{ label }}</span>
          </div>
          <VirtualList :items="group.rows" :item-key="(_, i) => i" :estimate="42">
            <template #default="{ item }">
              <div role="row" class="line">
                <strong role="rowheader">{{ item.label }}</strong>
                <span v-for="[key, label] in group.columns" :key="key" role="cell" :class="{ muted: item[key] == null }">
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
.role-filter { max-width: 100%; }
.role-filter .input { width: 14rem; min-width: 0; }
.breakdown { min-width: 0; }
.dates .ui-dt { width: auto; }
h2 { font-size: 16px; margin: 0; }
.breakdown h2 { margin-bottom: 8px; }
.line { display: grid; grid-template-columns: minmax(0, 1.6fr) repeat(var(--columns), minmax(0, 1fr)); gap: 12px; align-items: baseline; padding: 10px 0; font-size: 13px; border-bottom: 1px solid var(--line); font-variant-numeric: tabular-nums; text-align: right; }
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

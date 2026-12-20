<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ApiError, get } from "../../../api";
import { fmtTime, state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import { isPlanTask, memberTask } from "../../agent/lib/decision-plan";
import { modelLabel } from "../../agent/lib/model-names";
import DecisionRecordSheet from "../components/DecisionRecordSheet.vue";
import { DECISION_SCENES, type DecisionReport } from "../../../../../src/kernel/asks/decision-scenes";
import {
  LABEL_OPTIONS, RANGE_OPTIONS, groupLabel, groupOutcome, groupRecords, labelText, probabilityList, probText, rangeFrom,
  type DecisionRecord, type LabelFilter, type RangeFilter,
} from "../lib/decision-records";

/**
 * 判断记录（#/decisions）：决策模型每次轻判问了什么、看了什么、怎么答的。筛选记在地址里（task、scene、model、label、
 * range、adopted、runId），`group` 标出从运行详情点过来的那次判断，`record` 打开右侧的详情。
 */
const route = useRoute();
const router = useRouter();
// Members change their own questions on the account page; the AI settings are the owner's.
// The link opens the plan of the task filtered here, when it has one.
const PAGE = 100;

const str = (v: unknown) => (typeof v === "string" ? v : "");
const task = computed(() => str(route.query.task));
// 分诊和“本人已经知道”的旧记录只有场景没有任务：按任务筛的用任务，否则用场景。成员看不到只有本人一层的任务。
const planLink = computed(() => {
  const owner = !state.me || state.me.role === "owner";
  const which = [task.value, scene.value].find((t) => (owner ? isPlanTask(t) : memberTask(t)));
  const query: Record<string, string> = { card: "decision-plan", ...(which ? { task: which } : {}) };
  return owner ? { path: "/settings", query: { tab: "agents", section: "decision", ...query } } : { path: "/account", query };
});
const scene = computed(() => str(route.query.scene));
const model = computed(() => str(route.query.model));
const label = computed(() => str(route.query.label) as LabelFilter);
const runId = computed(() => str(route.query.runId));
const focusGroup = computed(() => str(route.query.group));
const range = computed<RangeFilter>(() => {
  const r = str(route.query.range);
  if (RANGE_OPTIONS.some((o) => o.value === r)) return r as RangeFilter;
  return runId.value ? "all" : "7d";
});
const adoptedOnly = computed(() => route.query.adopted === "1");
const openRecord = computed(() => str(route.query.record));

function setQuery(patch: Record<string, string | undefined>) {
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...route.query, ...patch })) if (typeof v === "string" && v) q[k] = v;
  void router.replace({ path: route.path, query: q });
}
function openDetail(id: string) {
  void router.push({ path: route.path, query: { ...route.query, record: id } });
}
function closeDetail() {
  if (window.history.state?.back?.startsWith?.("/decisions")) router.back();
  else setQuery({ record: undefined });
}

// ---------------------------------------------------------------- report: task names, questions, models
const report = ref<DecisionReport | null>(null);
onMounted(() => void get<DecisionReport>("/api/ai/decision/report?days=90").then((r) => (report.value = r)).catch(() => {}));
const taskLabels = computed<Record<string, string>>(() => ({
  ...Object.fromEntries(Object.entries(DECISION_SCENES).map(([k, s]) => [k, s.label])),
  ...Object.fromEntries((report.value?.tasks ?? []).map((t) => [t.id, t.label])),
}));
const taskName = (t: string) => taskLabels.value[t] ?? t;

// ---------------------------------------------------------------- records
const records = ref<DecisionRecord[]>([]);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const error = ref("");
const forbidden = ref(false);
let seq = 0;
const filterKey = computed(() => JSON.stringify([task.value, scene.value, model.value, label.value, runId.value, range.value]));

function params(offset: number) {
  const p = new URLSearchParams();
  if (task.value) p.set("task", task.value);
  if (scene.value) p.set("scene", scene.value);
  if (model.value) p.set("model", model.value);
  if (label.value) p.set("label", label.value);
  if (runId.value) p.set("runId", runId.value);
  const from = rangeFrom(range.value);
  if (from) p.set("from", from);
  p.set("limit", String(PAGE));
  p.set("offset", String(offset));
  return p.toString();
}
async function load(more = false) {
  const request = ++seq;
  if (more) loadingMore.value = true;
  else {
    loading.value = true;
    records.value = [];
    hasMore.value = false;
  }
  error.value = "";
  forbidden.value = false;
  try {
    const r = await get<{ records: DecisionRecord[]; hasMore: boolean }>(`/api/ai/decision/records?${params(more ? records.value.length : 0)}`);
    if (request !== seq) return;
    records.value = more ? [...records.value, ...r.records] : r.records;
    hasMore.value = r.hasMore;
  } catch (e) {
    if (request !== seq) return;
    if (e instanceof ApiError && e.status === 403) forbidden.value = true;
    else error.value = (e as Error).message;
  } finally {
    if (request === seq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}
watch(filterKey, () => void load(), { immediate: true });

const groups = computed(() => {
  const shown = adoptedOnly.value ? records.value.filter((r) => r.adopted && !r.shadow) : records.value;
  return groupRecords(shown);
});

// ---------------------------------------------------------------- filter options
const taskOptions = computed(() => {
  const ids = new Set<string>([...(report.value?.tasks ?? []).map((t) => t.id), ...(report.value?.models ?? []).map((m) => m.task), ...records.value.map((r) => r.task)]);
  if (task.value) ids.add(task.value);
  return [{ value: "", label: "全部任务" }, ...[...ids].sort((a, b) => taskName(a).localeCompare(taskName(b), "zh")).map((t) => ({ value: t, label: taskName(t), hint: taskName(t) !== t ? t : undefined }))];
});
const questionOptions = computed(() => {
  const q = new Map<string, string>();
  for (const m of report.value?.models ?? []) if (m.questionId && (!task.value || m.task === task.value)) q.set(m.questionId, q.get(m.questionId) ?? "");
  for (const r of records.value) if (r.questionId !== r.task && (!task.value || r.task === task.value)) q.set(r.questionId, r.question);
  if (scene.value) q.set(scene.value, q.get(scene.value) ?? "");
  return [{ value: "", label: "全部题目" }, ...[...q].sort(([a], [b]) => a.localeCompare(b)).map(([id, text]) => ({ value: id, label: id, hint: text ? text.slice(0, 40) : undefined }))];
});
const modelOptions = computed(() => {
  const ms = new Set<string>();
  for (const m of report.value?.models ?? []) if (!task.value || m.task === task.value) ms.add(m.model);
  for (const r of records.value) ms.add(r.model);
  if (model.value) ms.add(model.value);
  return [{ value: "", label: "全部模型" }, ...[...ms].filter(Boolean).sort().map((m) => ({ value: m, label: modelLabel(m) }))];
});
const filtersOpen = ref(!!(scene.value || model.value || adoptedOnly.value));
const moreFilters = computed(() => [scene.value, model.value, adoptedOnly.value].filter(Boolean).length);
const anyFilter = computed(() => !!(task.value || scene.value || model.value || label.value || runId.value || adoptedOnly.value || range.value !== "all"));
/** Nothing in the chosen time but no other filter: whether there is any record at all, to tell "none yet" from "none lately". */
const everAny = ref<boolean | null>(null);
watch([loading, () => records.value.length], () => {
  if (loading.value) return void (everAny.value = null);
  if (records.value.length || error.value || forbidden.value) return;
  const onlyRange = !(task.value || scene.value || model.value || label.value || runId.value || adoptedOnly.value);
  if (!onlyRange) return;
  if (range.value === "all") return void (everAny.value = false);
  const request = seq;
  void get<{ records: unknown[] }>("/api/ai/decision/records?limit=1").then((r) => request === seq && (everAny.value = r.records.length > 0)).catch(() => request === seq && (everAny.value = true));
});
const checkingEver = computed(() => !records.value.length && everAny.value === null && range.value !== "all" && !error.value && !forbidden.value
  && !(task.value || scene.value || model.value || label.value || runId.value || adoptedOnly.value));
const noneYet = computed(() => !anyFilter.value || (everAny.value === false && !(task.value || scene.value || model.value || label.value || runId.value || adoptedOnly.value)));
function clearFilters() {
  void router.replace({ path: route.path, query: { range: "all" } });
}

</script>

<template>
  <div class="page decisions">
    <div class="page-head">
      <div>
        <h1>判断记录</h1>
        <p>决策模型每次轻判问了什么、看了哪些材料、怎么答的。记录保留 90 天。</p>
      </div>
      <span class="spacer" />
      <router-link class="btn ghost sm" :to="planLink">判断方案</router-link>
      <router-link class="btn ghost sm" to="/settings?tab=agents&section=decision">决策设置</router-link>
      <button class="btn ghost sm" type="button" :disabled="loading" @click="load()">刷新</button>
    </div>

    <div class="filters">
      <div class="frow">
        <UiSelect :model-value="task" size="sm" width="200px" aria-label="任务" :options="taskOptions" :search-at="10" @change="(v) => setQuery({ task: v as string, scene: undefined })" />
        <UiSegmented :model-value="range" size="sm" aria-label="时间" :options="RANGE_OPTIONS" @change="(v) => setQuery({ range: v as string })" />
        <button type="button" class="btn ghost sm more-toggle" :class="{ on: moreFilters > 0 }" :aria-expanded="filtersOpen" aria-controls="decision-filters" @click="filtersOpen = !filtersOpen">筛选<span v-if="moreFilters" class="n">{{ moreFilters }}</span><Icon name="down" :size="13" class="chev" :class="{ open: filtersOpen }" /></button>
      </div>
      <div class="frow">
        <span class="small muted">抽查结果</span>
        <UiSegmented :model-value="label" size="sm" aria-label="抽查结果" :options="LABEL_OPTIONS" @change="(v) => setQuery({ label: v as string })" />
      </div>
      <div v-if="filtersOpen" id="decision-filters" class="frow more">
        <UiSelect :model-value="scene" size="sm" width="180px" aria-label="题目" :options="questionOptions" @change="(v) => setQuery({ scene: v as string })" />
        <UiSelect :model-value="model" size="sm" width="220px" aria-label="模型" :options="modelOptions" :search-at="10" @change="(v) => setQuery({ model: v as string })" />
        <UiCheckbox :model-value="adoptedOnly" size="sm" class="small" @change="(v) => setQuery({ adopted: v ? '1' : undefined })">只看被采用的</UiCheckbox>
      </div>
      <div v-if="runId" class="frow">
        <span class="chip small">只看一次运行的判断<button class="btn ghost sm icon" type="button" aria-label="不再只看这次运行" @click="setQuery({ runId: undefined, group: undefined })"><Icon name="x" :size="12" /></button></span>
        <router-link class="small" :to="`/runs/${runId}`">看这次运行</router-link>
      </div>
    </div>

    <Skeleton v-if="loading || checkingEver" :rows="6" />
    <div v-else-if="forbidden" class="empty">
      <h3>只有本人能看判断记录</h3>
      <p>判断记录里有给模型看的原始材料，所以只对本人开放。</p>
    </div>
    <div v-else-if="error" class="empty" role="alert">
      <h3>读不到判断记录</h3>
      <p>{{ error }}</p>
      <button class="btn ghost sm" type="button" @click="load()">重试</button>
    </div>
    <div v-else-if="!groups.length && noneYet" class="empty">
      <h3>还没有判断记录</h3>
      <p>决策模型第一次轻判之后，这里会列出每一题的问法、材料和回答。</p>
      <router-link class="btn ghost sm" to="/settings?tab=agents&section=decision">去看决策设置</router-link>
    </div>
    <div v-else-if="!groups.length" class="empty">
      <h3>没有符合筛选的记录</h3>
      <p>{{ records.length ? `已加载的 ${records.length} 条里没有被采用的回答。` : "换个时间范围或去掉几个筛选试试。" }}</p>
      <div class="row empty-acts">
        <button v-if="hasMore" class="btn ghost sm" type="button" :disabled="loadingMore" @click="load(true)">{{ loadingMore ? "加载中…" : "加载更多" }}</button>
        <button class="btn ghost sm" type="button" @click="clearFilters">清除筛选</button>
      </div>
    </div>
    <template v-else>
      <VirtualList :items="groups" :item-key="(g) => g.key" :estimate="190">
        <template #default="{ item: g }">
          <section class="judgement" :class="{ focus: focusGroup && g.key === focusGroup }" :aria-label="`${taskName(g.task)} ${fmtTime(g.at)}`">
            <header class="j-head">
              <span class="j-time small muted">{{ fmtTime(g.at) }}</span>
              <strong class="j-task">{{ taskName(g.task) }}</strong>
              <span class="j-outcome small" :class="groupOutcome(g).tone">{{ groupOutcome(g).text }}</span>
              <span v-if="groupLabel(g)" class="badge" :class="groupLabel(g)!.tone">{{ groupLabel(g)!.text }}</span>
              <span class="spacer" />
              <router-link v-if="g.runId && !runId" class="small muted" :to="`/runs/${g.runId}`">运行</router-link>
            </header>
            <ul class="lines">
              <li v-for="r in g.rows" :key="r.id">
                <button type="button" class="line" :class="{ shadow: r.shadow, dim: !r.adopted && !r.shadow }" :aria-label="`看这条记录：${r.question}`" @click="openDetail(r.id)">
                  <span class="q">
                    <code v-if="r.questionId !== r.task" class="qid small">{{ r.questionId }}</code>
                    <span class="q-text ellipsis" :title="r.question">{{ r.question }}</span>
                  </span>
                  <span class="m small ellipsis" :title="modelLabel(r.model)">{{ modelLabel(r.model) }}<template v-if="r.tier != null"> · {{ r.tier }} 级</template></span>
                  <span class="a small">
                    <span v-if="!r.choice" class="muted">没答上</span>
                    <template v-else><template v-for="(p, k) in probabilityList(r.probabilities)" :key="p.key"><span v-if="k" class="muted">/</span><span class="p" :class="{ chosen: p.key === r.choice }">{{ p.name }} <span class="mono">{{ probText(p.value) }}</span></span></template></template>
                  </span>
                  <span class="tags">
                    <span v-if="r.shadow" class="badge">影子</span>
                    <span v-else-if="r.adopted" class="badge accent">采用</span>
                    <span v-if="labelText(r)" class="badge" :class="labelText(r)!.tone">{{ labelText(r)!.text }}</span>
                  </span>
                </button>
              </li>
            </ul>
          </section>
        </template>
      </VirtualList>
      <div class="list-foot">
        <button v-if="hasMore" class="btn ghost sm" type="button" :disabled="loadingMore" @click="load(true)">{{ loadingMore ? "加载中…" : "加载更多" }}</button>
        <span v-else>{{ groups.length }} 次判断，已经到底</span>
      </div>
    </template>

    <DecisionRecordSheet v-if="openRecord" :id="openRecord" :task-name="taskName" @close="closeDetail" />
  </div>
</template>

<style scoped>
.filters {
  display: grid;
  gap: 8px;
  margin-bottom: 16px;
}
.frow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.frow.more {
  padding-top: 8px;
  border-top: 1px dashed var(--line);
}
.more-toggle {
  gap: 4px;
  color: var(--ink-2);
}
.more-toggle .n {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
  text-align: center;
}
.more-toggle .chev {
  color: var(--muted);
  transition: transform 0.15s ease;
}
.more-toggle .chev.open {
  transform: rotate(180deg);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 2px 0 10px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
}
.chip .btn.icon {
  width: 20px;
  height: 20px;
  padding: 0;
  color: inherit;
}
.empty-acts {
  justify-content: center;
}
.judgement {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  padding: 12px 0 10px;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}
.judgement.focus {
  box-shadow: inset 3px 0 0 var(--accent);
  padding-left: 12px;
}
.j-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  min-width: 0;
  margin-bottom: 4px;
}
.j-task {
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.j-outcome {
  color: var(--ink-2);
}
.j-outcome.muted {
  color: var(--muted);
}
.lines {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}
.line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 190px) 190px 92px;
  gap: 4px 12px;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 6px 4px;
  border: 0;
  border-radius: 6px;
  background: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.line:hover {
  background: var(--hover);
}
.line:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.line.shadow,
.line.dim {
  color: var(--muted);
}
.q {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.qid {
  flex: none;
  color: var(--muted);
}
.q-text {
  min-width: 0;
  font-size: 13.5px;
}
.m {
  min-width: 0;
  color: var(--ink-2);
}
.line.shadow .m,
.line.dim .m {
  color: var(--muted);
}
.a {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  white-space: nowrap;
}
.a {
  gap: 5px;
}
.a .p {
  color: var(--muted);
}
.a .p .mono {
  font-size: 11.5px;
}
.a .p.chosen {
  color: var(--ink);
  font-weight: 650;
}
.tags {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
}
@media (max-width: 760px) {
  .line {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .q {
    grid-column: 1 / -1;
  }
  .m {
    grid-column: 1 / -1;
  }
  .a {
    grid-column: 1;
  }
  .tags {
    grid-column: 2;
  }
}
</style>

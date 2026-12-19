<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get } from "../../../../api";
import { toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import AiModelPick from "../AiModelPick.vue";
import { modelLabel } from "../../lib/model-names";
import type { DecisionReport } from "../../../../../../src/kernel/asks/decision-scenes";

/**
 * 设置 → 后端与模型 → 决策 → 分级（config `ai.decision.tiers` / `routes`, src/kernel/asks/decision-tiers.ts）：
 * 几级模型，每级几个模型怎么合起来算、可以带只记结果的影子模型；某个任务按哪几级依次问。没写路线的任务照旧用
 * 上面的模型池。改动先留在这里，整份保存（`tiers` 和 `routes` 一起换掉，其余决策设置原样带上）。
 */
type Pick = { provider: string; model: string };
type Agree = "all" | "majority" | "any";
type TierRow = { name: string; models: Pick[]; agree: Agree; shadow: Pick[] };
type RouteRow = { task: string; tiers: string[] };
type Choice = { default: string; models: string[] };

const props = defineProps<{
  decision: { tiers?: Record<string, { models: Pick[]; agree?: Agree; shadow?: Pick[] }>; routes?: Record<string, string[]> };
  providers: { value: string; label: string; hint?: string }[];
  choices: Record<string, Record<string, Choice>> | undefined;
}>();
const emit = defineEmits<{ save: [patch: { tiers: Record<string, { models: Pick[]; agree: Agree; shadow?: Pick[] }>; routes: Record<string, string[]> }] }>();

const AGREE: { value: Agree; label: string; title: string }[] = [
  { value: "all", label: "全部一致", title: "这一级的模型答得都一样才算定下" },
  { value: "majority", label: "多数", title: "过半的模型答得一样就算定下" },
  { value: "any", label: "任一", title: "有一个答了就算定下；有人认为可以打住时先听它的" },
];

// ---------------------------------------------------------------- draft
const tiers = ref<TierRow[]>([]);
const routes = ref<RouteRow[]>([]);
/** Problems shown under the tier or route they are about, keyed `tier:<i>` / `route:<i>`. */
const errors = ref<Record<string, string>>({});
const saved = computed(() => JSON.stringify([fromConfigTiers(), fromConfigRoutes()]));
function fromConfigTiers(): TierRow[] {
  return Object.entries(props.decision.tiers ?? {}).map(([name, t]) => ({ name, models: t.models.map((m) => ({ ...m })), agree: t.agree ?? "all", shadow: (t.shadow ?? []).map((m) => ({ ...m })) }));
}
function fromConfigRoutes(): RouteRow[] {
  return Object.entries(props.decision.routes ?? {}).map(([task, list]) => ({ task, tiers: [...list] }));
}
function reset() {
  tiers.value = fromConfigTiers();
  routes.value = fromConfigRoutes();
  errors.value = {};
}
watch(saved, reset, { immediate: true });
const dirty = computed(() => JSON.stringify([tiers.value, routes.value]) !== saved.value);

function newName() {
  const used = new Set(tiers.value.map((t) => t.name));
  for (const n of ["快", "稳", "细"]) if (!used.has(n)) return n;
  let i = tiers.value.length + 1;
  while (used.has(`第 ${i} 级`)) i++;
  return `第 ${i} 级`;
}
const firstProvider = computed(() => props.providers[0]?.value ?? "");
function addTier() {
  tiers.value.push({ name: newName(), models: [{ provider: firstProvider.value, model: "" }], agree: "all", shadow: [] });
}
function routesUsing(name: string) {
  return routes.value.filter((r) => r.tiers.includes(name));
}
function removeTier(i: number) {
  const name = tiers.value[i]!.name;
  const using = routesUsing(name);
  if (using.length) {
    errors.value = { ...errors.value, [`tier:${i}`]: `还有 ${using.length} 个任务的路线用着「${name}」（${using.map((r) => taskName(r.task)).join("、")}），先在下面的路线里去掉它` };
    return;
  }
  tiers.value.splice(i, 1);
  errors.value = {};
}
function rename(i: number, raw: string) {
  const name = raw.trim();
  const old = tiers.value[i]!.name;
  if (name === old) return;
  if (!name) return void (errors.value = { ...errors.value, [`tier:${i}`]: "名字不能空着" });
  if (name.length > 40) return void (errors.value = { ...errors.value, [`tier:${i}`]: "名字最多 40 个字" });
  if (tiers.value.some((t, n) => n !== i && t.name === name)) return void (errors.value = { ...errors.value, [`tier:${i}`]: `已经有一级叫「${name}」` });
  tiers.value[i]!.name = name;
  for (const r of routes.value) r.tiers = r.tiers.map((t) => (t === old ? name : t));
  const { [`tier:${i}`]: _, ...rest } = errors.value;
  errors.value = rest;
}
function addModel(list: Pick[]) {
  const used = new Set(list.map((m) => m.provider));
  list.push({ provider: props.providers.find((p) => !used.has(p.value))?.value ?? firstProvider.value, model: "" });
}
/** The keys that can answer decisions, and any a tier already names that is not among them (kept, marked). */
const providerOptions = computed(() => {
  const named = new Set(props.providers.map((p) => p.value));
  const extra = [...new Set(tiers.value.flatMap((t) => [...t.models, ...t.shadow].map((m) => m.provider)))].filter((p) => p && !named.has(p));
  return [...props.providers, ...extra.map((p) => ({ value: p, label: p, hint: "不在能做决策的 key 里" }))];
});
const choiceOf = (provider: string) => (provider ? props.choices?.[provider]?.decision : undefined);

// ---------------------------------------------------------------- tasks
/** Names of tasks that sent to a model lately (`GET /api/runs/sends`); the report adds every task that goes through a light judgement. */
const sentLabels = ref<Record<string, string>>({});
const report = ref<DecisionReport | null>(null);
const reportError = ref("");
const reportLoading = ref(false);
let reportSeq = 0;
async function loadReport() {
  const seq = ++reportSeq;
  reportLoading.value = true;
  reportError.value = "";
  try {
    const r = await get<DecisionReport>("/api/ai/decision/report");
    if (seq === reportSeq) report.value = r;
  } catch (e) {
    if (seq === reportSeq) reportError.value = (e as Error).message;
  } finally {
    if (seq === reportSeq) reportLoading.value = false;
  }
}
onMounted(() => {
  void loadReport();
  void get<{ byTask: { task: string; label: string }[] }>("/api/runs/sends?days=90")
    .then((r) => (sentLabels.value = Object.fromEntries(r.byTask.filter((t) => t.label && t.label !== t.task).map((t) => [t.task, t.label]))))
    .catch(() => {});
});
const taskLabels = computed<Record<string, string>>(() => ({ ...sentLabels.value, ...Object.fromEntries((report.value?.tasks ?? []).map((t) => [t.id, t.label])) }));
const taskName = (task: string) => taskLabels.value[task] ?? task;
const taskOptions = computed(() => {
  const routed = new Set(routes.value.map((r) => r.task));
  const known = new Set([...(report.value?.tasks ?? []).map((t) => t.id), ...(report.value?.models.map((m) => m.task) ?? [])]);
  return [...known].filter((t) => !routed.has(t)).sort().map((t) => ({ value: t, label: taskName(t), hint: t }));
});
const newTask = ref("");
const typedTask = ref("");
function addRoute(task: string) {
  const id = task.trim();
  if (!id) return;
  if (routes.value.some((r) => r.task === id)) return toast("这个任务已经有路线了", "error");
  if (!tiers.value.length) return toast("先加一级模型", "error");
  routes.value.push({ task: id, tiers: [tiers.value[0]!.name] });
  newTask.value = "";
  typedTask.value = "";
}
function moveTier(r: RouteRow, i: number, step: number) {
  const list = [...r.tiers];
  [list[i], list[i + step]] = [list[i + step]!, list[i]!];
  r.tiers = list;
}
const addableTiers = (r: RouteRow) => tiers.value.filter((t) => !r.tiers.includes(t.name)).map((t) => ({ value: t.name, label: t.name }));

// ---------------------------------------------------------------- save
function validate() {
  const found: Record<string, string> = {};
  tiers.value.forEach((t, i) => {
    if (!t.models.length) found[`tier:${i}`] = "至少要有一个模型";
    else if ([...t.models, ...t.shadow].some((m) => !m.provider || !m.model.trim())) found[`tier:${i}`] = "每一行都要选提供方并填模型";
  });
  routes.value.forEach((r, i) => {
    if (!r.tiers.length) found[`route:${i}`] = "路线里至少要有一级；不想分级就移除这条路线";
  });
  errors.value = found;
  return !Object.keys(found).length;
}
function save() {
  if (!validate()) return toast("有几处还没填好，见标红的说明", "error");
  emit("save", {
    tiers: Object.fromEntries(tiers.value.map((t) => [t.name, { models: t.models.map(({ provider, model }) => ({ provider, model: model.trim() })), agree: t.agree, ...(t.shadow.length ? { shadow: t.shadow.map(({ provider, model }) => ({ provider, model: model.trim() })) } : {}) }])),
    routes: Object.fromEntries(routes.value.map((r) => [r.task, r.tiers])),
  });
}

// ---------------------------------------------------------------- results
const grouped = computed(() => {
  const by = new Map<string, DecisionReport["models"]>();
  for (const m of report.value?.models ?? []) by.set(m.task, [...(by.get(m.task) ?? []), m]);
  return [...by].map(([task, rows]) => ({ task, rows: [...rows].sort((a, b) => Number(a.shadow) - Number(b.shadow) || b.answers - a.answers) }));
});
/** One row of the results opens 判断记录 on the same task, question and model. */
const recordsLink = (m: DecisionReport["models"][number]) => ({ path: "/decisions", query: { task: m.task, ...(m.questionId ? { scene: m.questionId } : {}), model: m.model, range: "30d" } });
const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "—");
</script>

<template>
  <div class="card pad stack tiers-card">
    <div class="section-title">决策模型分级</div>
    <HelpText>给某个任务排几级模型依次问：前一级定不下来的题才交给下一级。没排路线的任务照旧用上面的决策模型。</HelpText>

    <div v-if="!providers.length" class="small muted">还没有能做决策的 API key：先到“API key”里添加，再回来分级。</div>
    <template v-if="providers.length || tiers.length || routes.length">
      <div v-for="(t, i) in tiers" :key="i" class="tier">
        <div class="tier-head">
          <input class="input sm tier-name" :value="t.name" maxlength="40" :aria-label="`第 ${i + 1} 级的名字`" @change="rename(i, ($event.target as HTMLInputElement).value)" />
          <UiSegmented v-model="t.agree" size="sm" :aria-label="`${t.name}：怎么算定下`" :options="AGREE" />
          <span class="spacer" />
          <span v-if="routesUsing(t.name).length" class="small muted">{{ routesUsing(t.name).length }} 个任务在用</span>
          <button class="btn ghost sm icon" type="button" :aria-label="`移除 ${t.name}`" title="移除这一级" @click="removeTier(i)"><Icon name="x" :size="14" /></button>
        </div>
        <p v-if="errors[`tier:${i}`]" class="small bad" role="alert">{{ errors[`tier:${i}`] }}</p>
        <div v-for="(group, g) in [t.models, t.shadow]" :key="g" class="picks">
          <div class="picks-title small muted">{{ g === 0 ? "参与决定的模型" : "影子模型" }}<span v-if="g === 1">：只回答、记下结果，不参与决定，用来比较</span></div>
          <div v-for="(m, k) in group" :key="k" class="tier-pick">
            <UiSelect :model-value="m.provider" width="180px" :options="providerOptions" :aria-label="`${t.name}：${g === 0 ? '模型' : '影子模型'} ${k + 1} 的提供方`" @change="(v) => { m.provider = v as string; m.model = '' }" />
            <AiModelPick :key="m.provider" class="pick-model" :model-value="m.model" :choice="choiceOf(m.provider)" :label="`${t.name}：${g === 0 ? '模型' : '影子模型'} ${k + 1}`" @change="(v) => (m.model = v)" />
            <button class="btn ghost sm icon" type="button" :disabled="g === 0 && group.length === 1" :aria-label="`去掉${g === 0 ? '模型' : '影子模型'} ${k + 1}`" @click="group.splice(k, 1)"><Icon name="x" :size="12" /></button>
          </div>
          <button class="btn ghost sm add" type="button" :disabled="group.length >= 8" @click="addModel(group)"><Icon name="plus" :size="13" />{{ g === 0 ? "加一个模型" : "加一个影子模型" }}</button>
        </div>
      </div>
      <p v-if="!tiers.length" class="small muted">还没有分级。加一级，再给任务排路线。</p>
      <button class="btn ghost sm add" type="button" :disabled="tiers.length >= 8" @click="addTier"><Icon name="plus" :size="13" />加一级</button>

      <div class="routes">
        <div class="picks-title small"><strong>按任务排路线</strong><span class="muted"> · 从左到右依次问</span></div>
        <div v-for="(r, i) in routes" :key="r.task" class="route">
          <div class="route-task">
            <span class="route-label">{{ taskName(r.task) }}</span>
            <span v-if="taskName(r.task) !== r.task" class="mono muted small route-id" :title="r.task">{{ r.task }}</span>
          </div>
          <div class="route-tiers">
            <span v-for="(name, k) in r.tiers" :key="name" class="chip">
              <span class="chip-n">{{ k + 1 }}</span>{{ name }}
              <button class="btn ghost sm icon" type="button" :disabled="k === 0" :aria-label="`${taskName(r.task)}：把 ${name} 往前`" title="往前" @click="moveTier(r, k, -1)"><Icon name="left" :size="12" /></button>
              <button class="btn ghost sm icon" type="button" :disabled="k === r.tiers.length - 1" :aria-label="`${taskName(r.task)}：把 ${name} 往后`" title="往后" @click="moveTier(r, k, 1)"><Icon name="right" :size="12" /></button>
              <button class="btn ghost sm icon" type="button" :aria-label="`${taskName(r.task)}：去掉 ${name}`" title="去掉" @click="r.tiers.splice(k, 1)"><Icon name="x" :size="12" /></button>
            </span>
            <UiSelect v-if="addableTiers(r).length" :key="r.tiers.join('|')" model-value="" size="sm" width="120px" placeholder="加一级…" :options="addableTiers(r)" :aria-label="`${taskName(r.task)}：加一级`" @change="(v) => v && r.tiers.push(v as string)" />
          </div>
          <button class="btn ghost sm" type="button" :aria-label="`移除 ${taskName(r.task)} 的路线`" @click="routes.splice(i, 1)">移除路线</button>
          <p v-if="errors[`route:${i}`]" class="small bad route-err" role="alert">{{ errors[`route:${i}`] }}</p>
        </div>
        <p v-if="!routes.length" class="small muted">还没有任务按分级问。</p>
        <div class="row wrap add-route">
          <UiSelect v-model="newTask" size="sm" width="240px" placeholder="选一个任务…" :options="taskOptions" :disabled="!tiers.length" aria-label="选一个任务" @change="(v) => addRoute(v as string)" />
          <span class="small muted">或</span>
          <input v-model="typedTask" class="input sm mono task-input" placeholder="任务 ID" aria-label="任务 ID" :disabled="!tiers.length" @keydown.enter.prevent="addRoute(typedTask)" />
          <button class="btn ghost sm" type="button" :disabled="!tiers.length || !typedTask.trim()" @click="addRoute(typedTask)">添加</button>
        </div>
        <p class="small muted">列表里是会先让决策模型判一下的任务；别的任务填它的 ID。</p>
      </div>

      <div v-if="dirty" class="savebar" role="status">
        <span class="small">改动还没保存</span>
        <span class="spacer" />
        <button class="btn ghost sm" type="button" @click="reset">放弃</button>
        <button class="btn primary sm" type="button" @click="save">保存</button>
      </div>
    </template>

    <div class="results">
      <div class="row wrap"><strong class="small">各模型的结果</strong><span class="muted small">最近 30 天</span><span class="spacer" /><router-link class="small" :to="{ path: '/decisions', query: { range: '30d' } }">看判断记录</router-link><button class="btn ghost sm" type="button" :disabled="reportLoading" @click="loadReport">刷新</button></div>
      <Skeleton v-if="reportLoading && !report" :rows="3" />
      <p v-else-if="reportError" class="hint" role="alert">读不到结果：{{ reportError }}</p>
      <p v-else-if="report && !grouped.length" class="small muted">最近 30 天还没有决策记录。</p>
      <div v-else-if="report" class="report-table">
        <table class="small">
          <thead><tr><th class="col-model">模型</th><th>回答</th><th title="和最后采用的结论一样">一致</th><th title="它说可以放行，事后发现需要你">漏看</th><th title="它说要谨慎，事后发现不需要">多看</th></tr></thead>
          <tbody v-for="g in grouped" :key="g.task">
            <tr class="task-row"><th colspan="5" scope="rowgroup">{{ taskName(g.task) }}<span v-if="taskName(g.task) !== g.task" class="mono muted task-id">{{ g.task }}</span></th></tr>
            <tr v-for="m in g.rows" :key="`${m.model}|${m.shadow}|${m.questionId ?? ''}`" :class="{ shadow: m.shadow }">
              <th scope="row" class="col-model"><span class="model-cell"><router-link class="model-name" :to="recordsLink(m)" :title="`看 ${modelLabel(m.model)} 的判断记录`">{{ modelLabel(m.model) }}</router-link><code v-if="m.questionId" class="muted small">{{ m.questionId }}</code><span v-if="m.shadow" class="badge">影子</span></span></th>
              <td>{{ m.answers }}</td>
              <td>{{ m.agreement }}<span class="muted pct"> · {{ pct(m.agreement, m.answers) }}</span></td>
              <td>{{ m.misses }}</td>
              <td>{{ m.wasted }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bad {
  margin: 0;
  color: var(--danger);
  overflow-wrap: anywhere;
}
.tier {
  display: grid;
  gap: 8px;
  padding: 12px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.tier-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.tier-name {
  width: 120px;
  font-weight: 600;
}
.picks {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.picks-title {
  overflow-wrap: anywhere;
}
.tier-pick {
  display: grid;
  grid-template-columns: 180px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  min-width: 0;
}
.pick-model {
  min-width: 0;
}
.add {
  justify-self: start;
}
.routes {
  display: grid;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.route {
  display: grid;
  grid-template-columns: minmax(0, 200px) minmax(0, 1fr) auto;
  gap: 6px 12px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}
.route-task {
  display: grid;
  min-width: 0;
}
.route-label {
  font-size: 14px;
  overflow-wrap: anywhere;
}
.route-id {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.route-tiers {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.route-err {
  grid-column: 1 / -1;
  margin: 0;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 2px 1px 8px;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  font-size: 13px;
  white-space: nowrap;
}
.chip .btn.icon {
  width: 22px;
  height: 22px;
  padding: 0;
}
.chip-n {
  margin-right: 4px;
  font-size: 11px;
  color: var(--muted);
}
.add-route {
  gap: 8px;
}
.task-input {
  width: 160px;
  max-width: 100%;
}
.savebar {
  position: sticky;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  z-index: 1;
}
.results {
  display: grid;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.report-table {
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
}
th,
td {
  padding: 6px 4px;
  border-bottom: 1px solid var(--line);
  text-align: left;
  font-weight: 400;
}
thead th {
  color: var(--muted);
}
.col-model {
  width: 44%;
}
.model-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.model-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-cell .badge {
  flex: none;
}
.task-id {
  margin-left: 8px;
  font-weight: 400;
}
.task-row th {
  padding-top: 10px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
tr.shadow > * {
  color: var(--muted);
}
@media (max-width: 640px) {
  .tier-pick {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .tier-pick > :first-child {
    grid-column: 1 / -1;
  }
  .pick-model {
    grid-column: 1;
  }
  .route {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .route-tiers {
    grid-column: 1 / -1;
    grid-row: 2;
  }
  .col-model {
    width: 40%;
  }
  .pct {
    display: none;
  }
}
</style>

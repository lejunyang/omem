<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post } from "../../../../api";
import { fmtTime, toast } from "../../../../store";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { allPages, methods, type Cohort, type Head, type LabelInfo, type Report, type World } from "../../lib/knowledge";
import KnowledgeReport from "./KnowledgeReport.vue";

const props = defineProps<{ refresh: number }>();
const emit = defineEmits<{ show: [id: string]; cases: [] }>();
const sets = ref<Cohort[]>([]), labels = ref<LabelInfo[]>([]), worlds = ref<World[]>([]);
const picked = ref(""), history = ref<Head[]>([]), current = ref(""), baseline = ref(""), world = ref(""), moment = ref("current"), arm = ref("index");
const name = ref(""), selected = ref<string[]>([]), purpose = ref("debug");
const loading = ref(true), busy = ref(false), editing = ref(false), error = ref(""), report = ref<Report>();
const choices = computed(() => sets.value.map(s => ({ value: s.id, label: `${s.name} · 第 ${s.edition} 版 · ${s.purpose === "debug" ? "调试" : "保留"}` })));
const selection = computed(() => sets.value.find(s => s.id === picked.value));
const reportOptions = computed(() => history.value.map(r => ({ value: r.id, label: `${fmtTime(r.at)} · ${methods.find(m => m.value === r.settings.arm)?.label} · ${r.settings.world ? "冻结库" : "当前库"}`, hint: r.id })));
const bases = computed(() => [{ value: "", label: "暂不对照" }, ...reportOptions.value.filter(r => r.value !== current.value || baseline.value === current.value)]);
const base = computed(() => sets.value.filter(s => s.name === name.value.trim()).sort((a,b) => b.edition - a.edition)[0]);
const available = (l: LabelInfo) => !l.stale && l.state === "reviewed" && !(purpose.value === "holdout" && l.diagnostic);
let seq = 0;
const fail = (e: unknown) => error.value = (e as Error).message;
async function refresh() {
  const mine = ++seq;
  try {
    const [s, keys] = await Promise.all([allPages<Cohort>("cohorts"), allPages<LabelInfo>("expectations")]);
    if (mine !== seq) return;
    sets.value = s.rows;
    worlds.value = s.worlds;
    labels.value = keys.rows;
    selected.value = selected.value.filter(id => labels.value.some(l => l.id === id && available(l)));
    if (report.value && !editing.value) await showReport();
    if (!selection.value && s.rows.length) {
      picked.value = s.rows[0].id;
      await loadHistory();
    }
    if (!s.rows.length) editing.value = true;
  } catch (e) { fail(e); }
  finally { loading.value = false; }
}
onMounted(refresh);
watch(() => props.refresh, refresh);
watch(purpose, () => selected.value = selected.value.filter(id => labels.value.some(l => l.id === id && available(l))));
async function loadHistory() {
  const id = picked.value;
  current.value = baseline.value = error.value = "";
  history.value = [];
  report.value = undefined;
  busy.value = true;
  try {
    history.value = (await allPages<Head>("cohorts/" + id + "/reports")).rows;
    if (history.value.length) {
      current.value = history.value[0].id;
      await showReport();
    }
  } catch (e) { fail(e); }
  finally { busy.value = false; }
}
async function showReport() {
  if (baseline.value === current.value) baseline.value = "";
  if (!current.value) return;
  busy.value = true;
  error.value = "";
  report.value = undefined;
  try {
    report.value = await get<Report>(`/api/evals/knowledge/${current.value}` + (baseline.value ? "?baseline=" + baseline.value : ""));
    const s = report.value.settings;
    arm.value = s.arm;
    world.value = s.world ?? "";
    moment.value = s.moment;
  } catch (e) { fail(e); }
  finally { busy.value = false; }
}
async function runSet() {
  busy.value = true;
  error.value = "";
  try {
    const data = await post<Report>("/api/evals/knowledge", { cohort: picked.value, arm: arm.value, world: world.value || undefined,
      moment: moment.value, baseline: baseline.value || undefined });
    history.value.unshift({ id: data.id, at: data.at, settings: data.settings });
    report.value = data;
    current.value = data.id;
  } catch (e) { fail(e); }
  finally { busy.value = false; }
}
function edit(clone = false) {
  const s = clone && selection.value;
  name.value = s ? s.name : "";
  purpose.value = s ? s.purpose : "debug";
  selected.value = s ? s.revisions.filter(id => labels.value.some(l => l.id === id && available(l))) : [];
  editing.value = true;
}
async function save() {
  busy.value = true;
  error.value = "";
  try {
    const set = await post<Cohort>("/api/evals/cohorts", { name: name.value, base: base.value?.id ?? null, purpose: purpose.value, revisions: selected.value });
    sets.value.unshift(set);
    picked.value = set.id;
    editing.value = false;
    toast("已固定 " + set.revisions.length + " 道题");
    await loadHistory();
  } catch (e) { fail(e); }
  finally { busy.value = false; }
}
</script>

<template>
  <div class="knowledge-sets">
    <p v-if="error" class="warn small" role="alert">{{ error }} <button type="button" class="linkish" @click="refresh">重新读取</button></p>
    <Skeleton v-if="loading" />
    <template v-else-if="editing">
      <div class="line">
        <strong>{{ base ? "固定新修订" : "新建固定题组" }}</strong>
        <span class="spacer" />
        <button type="button" class="btn ghost sm" @click="emit('cases')">去标注题目</button>
        <button v-if="sets.length" type="button" class="btn ghost sm" @click="editing = false">返回</button>
      </div>
      <p class="muted small">先在题目详情里独立标注、试跑和核实依据。调试题与保留题按任务和目标对象分开，历史报告始终对应当时固定的修订。</p>
      <div class="line">
        <input v-model="name" class="input" placeholder="题组名称" aria-label="题组名称" maxlength="100" />
        <UiSegmented size="sm" aria-label="题组用途" v-model="purpose" :options="[{value:'debug',label:'调试'}, {value:'holdout',label:'保留'}]" />
      </div>
      <p v-if="!labels.length" class="muted small">还没有独立预期。点“去标注题目”，从需要复查的一道题开始。</p>
      <template v-else>
        <div class="line buttons">
          <span class="small">已选 {{ selected.length }} 道</span>
          <button type="button" class="linkish" @click="selected = labels.filter(available).slice(0, 500).map(l => l.id)">{{ labels.length > 500 ? "选用前 500 道可用题" : "全选可用题" }}</button>
          <button type="button" class="linkish" @click="selected = []">清空</button>
          <span class="spacer" />
          <button type="button" class="btn primary sm" :disabled="busy || !name.trim() || !selected.length || selected.length > 500" @click="save">{{ base ? "固定为第 " + (base.edition + 1) + " 版" : "固定题组" }}</button>
        </div>
        <VirtualList :items="labels" :item-key="l => l.id" :estimate="66">
          <template #default="{ item }">
            <div class="entry">
              <UiCheckbox :aria-label="item.query" :value="item.id" v-model="selected" :disabled="!available(item)" />
              <div>
                <button type="button" class="linkish" @click="emit('show', item.caseId)">{{ item.query }}</button>
                <div class="muted small">{{ item.family }} · 第 {{ item.edition }} 版 · {{ item.stale ? "待复核" : item.state === "draft" ? "草稿" : item.diagnostic ? "已核实，仅限调试" : "已核实" }}</div>
              </div>
            </div>
          </template>
        </VirtualList>
      </template>
    </template>
    <template v-else-if="selection">
      <div class="line">
        <UiSelect v-model="picked" :disabled="busy" aria-label="固定题组" :options="choices" width="min(330px,100%)" @change="loadHistory" />
        <span class="small muted">{{ selection.revisions.length }} 道</span>
        <span class="spacer" />
        <button type="button" class="btn sm ghost" :disabled="busy" @click="edit(true)">修订本组</button>
        <button type="button" class="btn sm" :disabled="busy" @click="edit()">新建题组</button>
      </div>
      <div class="line controls">
        <UiSelect size="sm" aria-label="评测用的知识库" :disabled="busy" v-model="world" :options="[{value:'',label:'当前知识库'}, ...worlds.map(w => ({value:w.id,label:w.name,hint:fmtTime(w.at)}))]" width="min(190px,100%)" @change="moment='current'" />
        <UiSelect v-if="world" size="sm" aria-label="业务时间" :disabled="busy" v-model="moment" :options="[{value:'current',label:'按副本时点查'}, {value:'original',label:'仅早于提问的副本'}]" width="180px" />
        <UiSelect size="sm" aria-label="检索方法" :disabled="busy" v-model="arm" :options="methods" width="150px" />
        <button type="button" class="btn primary sm" :disabled="busy" @click="runSet">{{ busy ? "处理中…" : "评测本组" }}</button>
      </div>
      <p v-if="!busy && !history.length" class="muted small">这个修订还没有报告。首次运行只展示本次名次。</p>
      <div v-if="history.length" class="history">
        <label>查看报告<UiSelect v-model="current" :options="reportOptions" :disabled="busy" size="sm" width="100%" @change="showReport" /></label>
        <label>参照报告<UiSelect v-model="baseline" :options="bases" :disabled="busy" size="sm" width="100%" @change="showReport" /></label>
      </div>
      <div v-if="current && !busy" class="next small">
        <button v-if="baseline !== current" type="button" class="linkish" @click="baseline = current">下次与这份报告对照</button>
        <span v-else class="muted">下次评测将与这份报告对照</span>
      </div>
      <Skeleton v-if="busy" />
      <KnowledgeReport v-else-if="report" :key="report.id" :report="report" @show="id => emit('show', id)" />
    </template>
  </div>
</template>

<style scoped>
.knowledge-sets { min-width: 0; padding-top: 8px; }
.line, .entry { display: flex; align-items: center; gap: 8px; }
.line { flex-wrap: wrap; }
.line > .input { max-width: 320px; flex: 1; min-width: 160px; }
.controls, .buttons { margin: 14px 0; }
.entry { padding: 10px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.entry .linkish { text-align: left; }
.history { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 10px; }
.next { margin: 5px 0 0; text-align: right; }
.history label { display: grid; grid-template-columns: minmax(0,1fr); gap: 5px; font-size: 13px; }
.spacer { flex: 1; }
</style>

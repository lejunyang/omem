<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { get, post } from "../../../api";
import { relTime, toast } from "../../../store";
import { HEALTH, RUN_STATUS, origin, pct, type EvalCase, type EvalItem, type RetrievalReport } from "../lib/evals";
import EvalCaseSheet from "./EvalCaseSheet.vue";
import EvalNewSheet from "./EvalNewSheet.vue";
import EvalRunView from "./EvalRunView.vue";
import KnowledgeSets from "./knowledge/KnowledgeSets.vue";
import WorldResults from "./WorldResults.vue";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";

/**
 * 评测集 (src/evals, docs/v2/loops/evals.md): questions the owner asked, kept as cases with the evidence
 * their answer stood on and what the outside lookups returned; evaluations answer them again under
 * one or more configurations side by side. Two lists — the cases and the evaluations — each opening
 * in place: a case in a side sheet, an evaluation as the comparison view. Beside them what was measured
 * on frozen libraries (WorldResults.vue), which has its own questions.
 */
type Status = { judge: { profile: string; model: string | null } | null; notice: string | null; cases: { active: number; stale: number; retired: number; byAssistant: number }; running: string | null; lastCollect: { at: string; added: string[]; retired: number } | null };

const tab = ref<"cases" | "runs" | "worlds" | "knowledge">("cases");
const refresh = ref(0);
const status = ref<Status | null>(null);
const cases = ref<EvalCase[] | null>(null);
const runs = ref<EvalItem[] | null>(null);
const failed = ref("");
const scope = ref<"active" | "stale" | "all">("active");
const tag = ref("");
const search = ref("");
const openCase = ref<string | null>(null);
const openRun = ref<string | null>(null);
const creating = ref(false);
const retrieval = ref<RetrievalReport | null>(null);
const retrieving = ref(false);
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  const mine = ++seq;
  try {
    const [s, c, r] = await Promise.all([get<Status>("/api/evals/status"), get<{ cases: EvalCase[] }>("/api/evals/cases"), get<{ runs: EvalItem[] }>("/api/evals/runs")]);
    if (mine !== seq) return;
    status.value = s;
    cases.value = c.cases.filter((x) => x.status !== "retired");
    runs.value = r.runs;
    failed.value = "";
    // An evaluation in progress: look again in a few seconds, as long as this is on screen.
    clearTimeout(timer);
    if (r.runs.some((x) => x.status === "queued" || x.status === "running")) timer = setTimeout(load, 4000);
  } catch (e) {
    if (mine === seq) failed.value = (e as Error).message;
  }
}
// A link may name what to open: `?case=<题>` (the run page's 已在评测集) or `?eval=<评测>`.
const route = useRoute();
watch(
  () => [route.query.case, route.query.eval, route.query.result],
  ([c, e, r]) => {
    if (typeof r === "string") tab.value = "worlds";
    if (typeof c === "string" && /^ec[0-9a-z]+$/.test(c)) openCase.value = c;
    if (typeof e === "string" && /^ev[0-9a-z]+$/.test(e)) {
      tab.value = "runs";
      openRun.value = e;
    }
  },
  { immediate: true },
);
onMounted(load);
onBeforeUnmount(() => {
  seq++;
  clearTimeout(timer);
});

const tags = computed(() => [...new Set((cases.value ?? []).flatMap((c) => c.tags))].sort((a, b) => a.localeCompare(b)));
watch(tags, (t) => {
  if (tag.value && !t.includes(tag.value)) tag.value = "";
});
const shown = computed(() => {
  const q = search.value.trim().toLowerCase();
  return (cases.value ?? []).filter((c) => (scope.value === "all" || c.status === scope.value) && (!tag.value || c.tags.includes(tag.value)) && (!q || c.question.toLowerCase().includes(q) || c.reference.toLowerCase().includes(q)));
});
const lead = computed(() => {
  const s = status.value;
  if (!s) return "";
  const last = s.lastCollect?.added.length ? `，助手上次（${relTime(s.lastCollect.at)}）自己挑了 ${s.lastCollect.added.length} 道` : "";
  return `${s.cases.active} 道在用${s.cases.byAssistant ? `，其中 ${s.cases.byAssistant} 道是助手挑的` : ""}${s.cases.stale ? `，${s.cases.stale} 道过期` : ""}${last}`;
});
/** What a new evaluation would run when started from the list as filtered now. */
const filtered = computed(() => (scope.value !== "active" || tag.value || search.value.trim() ? shown.value.filter(c => c.kind !== "knowledge").map((c) => c.id) : null));

async function runRetrieval() {
  if (filtered.value && filtered.value.length > 500) {
    toast("筛选后超过 500 题，请按标签或关键词缩小范围再评测。", "error");
    return;
  }
  retrieval.value = null;
  retrieving.value = true;
  try {
    retrieval.value = await post<RetrievalReport>("/api/evals/retrieval", filtered.value ? { caseIds: filtered.value } : { set: "default" });
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    retrieving.value = false;
  }
}
const retrievalFigures = computed(() => {
  const r = retrieval.value;
  if (!r) return [];
  const n = (x: number) => (100 * x).toFixed(1);
  return [
    { label: "前 10 条命中行段", value: n(r.strictRecall10), unit: "%", hint: "每道题命中原答引用行段的比例，按题平均" },
    { label: "前 10 条找齐", value: r.complete10, unit: " 题", hint: "前 10 条覆盖所有引用的材料、页面和记忆，材料须命中引用行段" },
    { label: "nDCG@10", value: n(r.ndcg10), hint: "标准证据在前 10 条里排得多靠前，满分 100" },
    { label: "前 10 条找到", value: n(r.recall10), unit: "%", hint: "Recall@10：标准证据有多少出现在前 10 条" },
    { label: "前 50 条找到", value: n(r.recall50), unit: "%", hint: "Recall@50" },
    { label: "MRR@10", value: n(r.mrr10), hint: "第一条标准证据排第几，取倒数再平均，满分 100" },
  ];
});
const missedRows = computed(() => (retrieval.value?.rows ?? []).filter((r) => r.strict10 < r.gold).slice(0, 12));

function started(id: string) {
  creating.value = false;
  tab.value = "runs";
  openRun.value = id;
  void load();
}
const runLine = (r: EvalItem) => {
  if (r.status === "queued" || r.status === "running") return `${RUN_STATUS[r.status]} · 已跑完 ${r.progress} / ${r.cases} 题`;
  const s = r.summary;
  if (!s) return RUN_STATUS[r.status] ?? r.status;
  if (s.error && !s.configs.some((c) => c.scored)) return s.error;
  return [...s.configs.map((c) => `${c.key} ${c.scored ? pct(c.mean) : "没有打分"}${c.resolutionCases ? `，查到 ${pct(c.resolutionRate)}` : ""}${c.live ? `，实时查询 ${c.live} 次` : ""}`), ...s.pairs.map((p) => `${p.a} 对 ${p.b}：${p.aWins} 胜 ${p.ties} 平 ${p.bWins} 负`), s.drifted ? `${s.drifted} 题${HEALTH.drifted}` : ""].filter(Boolean).join(" · ");
};
</script>

<template>
  <section class="ev">
    <HelpText v-if="tab === 'knowledge'" lead>按固定的问题和依据检查检索结果。报告区分目标对象和有效行段。对照算法时选用同一份冻结库，工作文件专查独立标示。</HelpText>
    <HelpText v-else-if="tab !== 'worlds'" lead>
      把问过的问题固定成题，换模型、提示词或技能时拿它们重答一遍，并排比较谁答得好。一道题留下问题、当时引用的证据和外部查询的返回。重跑时知识库照常现查（只看得到提问那一刻之前的内容），外部查询只给当时查到过的结果，不会真的再查。同一次评测里的几个配置是同一时间在同一份知识库上跑的，可以互相比；不同日期的两次评测之间知识库变了，分数不能直接比。
    </HelpText>
    <HelpText v-else lead>把某一刻的整份知识库冻结下来，在副本里重写 Wiki、更新页面、整理记忆、检索，看换了设置之后变好还是变差。库不再变，隔多久跑的结果都能直接比。冻结和跑评测用命令行，这里看结果。</HelpText>
    <div class="ev-head">
      <UiSegmented v-model="tab" size="sm" aria-label="评测集视图" :options="[{ value: 'cases', label: `题${cases ? ` ${cases.length}` : ''}` }, { value: 'runs', label: `评测${runs ? ` ${runs.length}` : ''}` }, { value: 'knowledge', label: '知识回归' }, { value: 'worlds', label: '冻结库' }]" @change="openRun = null" />
      <span class="spacer" />
      <template v-if="tab === 'cases' || tab === 'runs'">
      <button type="button" class="btn ghost sm" :disabled="retrieving || !cases?.length" title="不起 Agent：用每道题的问题查现在的索引，看当时引用的证据排在哪" @click="runRetrieval">{{ retrieving ? "正在查…" : "检索评测" }}</button>
      <button type="button" class="btn primary sm" :disabled="!cases?.length" @click="creating = true">新建一次评测</button>
      </template>
    </div>
    <WorldResults v-if="tab === 'worlds'" />
    <KnowledgeSets v-else-if="tab === 'knowledge'" :refresh="refresh" @show="id => openCase = id" @cases="tab = 'cases'" />
    <template v-else>
    <p v-if="status?.notice" class="warn small">{{ status.notice }} <RouterLink :to="{ path: '/agents', query: { tab: 'agents', role: 'eval-judge' } }">去选</RouterLink></p>

    <div v-if="retrieval" class="retrieval">
      <div class="row">
        <strong class="small">检索评测</strong>
        <span class="muted small">{{ retrieval.cases }} / {{ retrieval.total }} 题计分，空结果 {{ retrieval.empty }} 题</span>
        <span class="spacer" />
        <button type="button" class="btn ghost sm" @click="retrieval = null">收起</button>
      </div>
      <p class="muted small">{{ retrieval.mode }}<template v-if="retrieval.cases"> · 平均 {{ retrieval.avgMs }} 毫秒，P95 {{ retrieval.p95Ms }} 毫秒</template></p>
      <MetricRow v-if="retrieval.cases" :items="retrievalFigures" even />
      <p v-if="retrieval.cases" class="small">前两项要求命中引用行段，后四项沿用旧算法，命中同一材料的其他段落也有分。</p>
      <details v-if="retrieval.skipped.length" class="small">
        <summary>有 {{ retrieval.skipped.length }} 题未计分</summary>
        <div v-for="r in retrieval.skipped.slice(0, 12)" :key="r.caseId" class="miss">
          <button type="button" class="linkish title" @click="openCase = r.caseId">{{ r.title }}</button>
          <span class="muted">{{ r.message }}</span>
        </div>
        <p v-if="retrieval.skipped.length > 12" class="muted">这里只列前 12 题。可按标签缩小范围，或在命令行查看完整结果。</p>
      </details>
      <div v-for="r in missedRows" :key="r.caseId" class="miss small">
        <button type="button" class="linkish title" @click="openCase = r.caseId">{{ r.title }}</button>
        <span class="muted">前 10 条命中行段 {{ r.strict10 }} / {{ r.gold }}，{{ !r.hits ? "空结果" : r.firstStrictAt ? "首次命中在第 " + r.firstStrictAt + " 条" : "前 50 条没有命中行段" }}<template v-if="r.later">，部分内容后来有改动</template><template v-if="r.missed.length">，未找到的材料有 {{ r.missed.slice(0, 3).join("、") }}</template></span>
      </div>
      <p class="muted small">当前索引无法还原历史排名。用 <code>omem eval retrieval --experience</code> 可单独对照提问前其他会话的使用记录。</p>
    </div>

    <Skeleton v-if="!cases && !failed" :rows="5" />
    <p v-else-if="failed" class="muted small">{{ failed }}</p>

    <template v-else-if="tab === 'cases' && cases">
      <div v-if="cases.length" class="filters">
        <input v-model="search" class="input sm search" type="search" placeholder="搜问题或参考答案" aria-label="搜问题或参考答案" />
        <UiSegmented v-model="scope" size="sm" aria-label="哪些题" :options="[{ value: 'active', label: '在用' }, { value: 'stale', label: '过期' }, { value: 'all', label: '全部' }]" />
        <UiSelect v-if="tags.length" v-model="tag" size="sm" width="140px" aria-label="按标签" :options="[{ value: '', label: '所有标签' }, ...tags.map((t) => ({ value: t, label: t }))]" />
      </div>
      <p v-if="cases.length" class="muted small">{{ lead }}。</p>
      <div v-if="!cases.length" class="empty-note">
        <p>评测集里还没有题。</p>
        <p class="muted small">在一次问答的运行页点“收进评测集”，或等助手每晚从被你纠正过、得到负面表情的问答里自己挑几道。</p>
        <RouterLink class="btn sm" :to="{ path: '/runs', query: { kind: 'ask' } }">去看最近的问答</RouterLink>
      </div>
      <p v-else-if="!shown.length" class="muted small">没有符合筛选的题。</p>
      <VirtualList v-else :items="shown" :item-key="(c) => c.id" :estimate="62">
        <template #default="{ item: c }">
          <button type="button" class="case" @click="openCase = c.id">
            <span class="q">{{ c.title }}</span>
            <span class="meta muted small">
              <span>{{ origin(c) }}</span>
              <span>提问于 {{ relTime(c.asOf) }}</span>
              <span v-if="(c.turnCount ?? 1) > 1" class="badge" title="整段会话收成的题：重答时一轮轮接着问">{{ c.turnCount }} 轮</span>
              <span v-for="t in c.tags" :key="t" class="badge">{{ t }}</span>
              <span v-if="c.kind === 'knowledge'" class="badge">只查知识</span>
              <span v-else-if="c.reference || c.rubric.length" class="badge ok">有参考答案</span>
              <span v-else class="badge">没有参考答案</span>
              <span v-if="!c.complete" class="badge warn" :title="c.missing.join('\n')">材料不全</span>
              <span v-if="c.status === 'stale'" class="badge warn">过期</span>
              <span v-if="c.pinned" class="badge accent">已固定</span>
            </span>
          </button>
        </template>
      </VirtualList>
    </template>

    <template v-else-if="tab === 'runs' && runs">
      <EvalRunView v-if="openRun" :id="openRun" @back="openRun = null" @open-case="(id) => (openCase = id)" />
      <template v-else>
        <div v-if="!runs.length" class="empty-note">
          <p>还没有跑过评测。</p>
          <p class="muted small">选一批题和一两个配置（模型、助手说明的版本、技能），并排重答后比较。</p>
          <button type="button" class="btn sm" :disabled="!cases?.length" @click="creating = true">新建一次评测</button>
        </div>
        <button v-for="r in runs" :key="r.id" type="button" class="case" @click="openRun = r.id">
          <span class="q">{{ r.title }}</span>
          <span class="meta muted small">
            <span class="badge" :class="{ ok: r.status === 'done', danger: r.status === 'failed', warn: r.status === 'running' || r.status === 'queued' }">{{ RUN_STATUS[r.status] ?? r.status }}</span>
            <span>{{ relTime(r.createdAt) }}</span>
            <span>{{ r.cases }} 题 × {{ r.configs.length }} 个配置</span>
          </span>
          <span class="muted small line">{{ runLine(r) }}</span>
        </button>
      </template>
    </template>
    </template>

    <EvalCaseSheet v-if="openCase" :id="openCase" @close="openCase = null" @changed="() => { refresh++; load(); }" />
    <EvalNewSheet v-if="creating" :active="status?.cases.active ?? 0" :tags="tags" :filtered="filtered" @close="creating = false" @started="started" />
  </section>
</template>

<style scoped>
.ev {
  display: grid;
  gap: 10px;
  min-width: 0;
  text-align: left;
}
.ev p {
  margin: 0;
  max-width: none;
}
.ev-head,
.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.search {
  flex: 1 1 180px;
  max-width: 320px;
  min-width: 0;
}
.warn {
  color: var(--warn);
}
.case {
  display: grid;
  gap: 4px;
  width: 100%;
  min-width: 0;
  padding: 10px 2px;
  border: 0;
  border-top: 1px solid var(--line);
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.case:hover,
.case:focus-visible {
  box-shadow: -8px 0 0 var(--hover), 8px 0 0 var(--hover);
  background: var(--hover);
}
.q {
  min-width: 0;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.line {
  min-width: 0;
  overflow-wrap: anywhere;
}
.empty-note {
  display: grid;
  gap: 6px;
  justify-items: start;
  padding: 18px 0;
}
.retrieval {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
}
.retrieval > .row {
  flex-wrap: wrap;
}
.retrieval > .row strong {
  white-space: nowrap;
}
.retrieval code {
  overflow-wrap: anywhere;
  word-break: break-all;
}
.miss {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.knowledge-sets :deep(.linkish),
.linkish {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.knowledge-sets :deep(.linkish:hover),
.linkish:hover {
  text-decoration: underline;
}
.miss .title {
  justify-self: start;
  text-align: left;
  overflow-wrap: anywhere;
}
</style>

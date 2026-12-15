<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { askTargetOf, loadAsks, type Loaded } from "../../search/lib/asks";
import { fmtTime, openCitation, relTime, state, toast } from "../../../store";
import AsksEditor from "../../search/components/AsksEditor.vue";
import RankBars from "../../../ui/charts/RankBars.vue";
import HelpText from "../../../ui/HelpText.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";

/**
 * The data page's 知识用上了没有, from the search log (docs/v2/loops/learning-loop.md, B): for pages, memories
 * and data definitions how many exist, were returned by a search while answering, were opened and were
 * cited (`GET /api/insights/search-funnel`); those written over 14 days ago and never returned, each page
 * or memory with its 问法 a click away; and for the owner the searches after which nothing was opened,
 * with the tasks they belonged to (`GET /api/insights/search-misses`). `kind`: the section's own filter
 * (页面 / 记忆 / 口径条目): only that kind is drawn and listed.
 */
const props = defineProps<{ from: string; to: string; space?: string; owner: boolean; kind?: string }>();

type Kind = "page" | "memory" | "definition";
type Counts = { total: number; found: number; opened: number; cited: number; neverFound: number };
type NeverFound = { kind: Kind; ref: string; title: string; writtenAt: string };
type Funnel = { from: string; to: string; byKind: Record<Kind, Counts>; neverFound: NeverFound[]; observation: { firstAt: string | null; retentionDays: number } };
type Task = { id: string; title: string; outcome: string; corrections: number; supplements: number };
type Miss = { id: string; runId: string; query: string; at: string; wholeRun: boolean; tasks: Task[] };
type Misses = { summary: { searches: number; unopened: number; unopenedRate: number | null; runs: number; unopenedRuns: number; tasks: { total: number; unfinished: number; corrected: number; supplement: number } }; candidates: Miss[] };

const KINDS: [Kind, string][] = [["page", "页面"], ["memory", "记忆"], ["definition", "口径条目"]];
const kindName = Object.fromEntries(KINDS) as Record<Kind, string>;

const funnel = ref<Funnel | null>(null);
const misses = ref<Misses | null>(null);
const loading = ref(true);
const error = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  loading.value = true;
  error.value = "";
  const p = new URLSearchParams({ from: props.from, to: props.to });
  if (props.space) p.set("space", props.space);
  try {
    const [f, m] = await Promise.all([
      get<Funnel>(`/api/insights/search-funnel?${p}`),
      props.owner && !props.space ? get<Misses>(`/api/insights/search-misses?from=${props.from}&to=${props.to}`).catch(() => null) : Promise.resolve(null),
    ]);
    if (n !== seq) return;
    funnel.value = f;
    misses.value = m;
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  } finally {
    if (n === seq) loading.value = false;
  }
}
watch(() => [props.from, props.to, props.space, props.owner], load, { immediate: true });

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
const STAGES: [keyof Counts, string][] = [["total", "现有"], ["found", "被搜到"], ["opened", "被打开"], ["cited", "被引用"]];
/** One ranking per kind: the four steps, each with its share of what exists. */
const kinds = computed(() => KINDS.filter(([kind]) => !props.kind || props.kind === "all" || props.kind === kind));
const charts = computed(() => kinds.value.flatMap(([kind, label]) => {
  const c = funnel.value?.byKind[kind];
  if (!c?.total) return [];
  return [{ kind, title: label, labels: STAGES.map(([, s]) => s), series: [{ name: label, values: STAGES.map(([k]) => c[k]) }],
    extras: [{ name: "占现有", values: STAGES.map(([k]) => pct(c[k], c.total)) }],
    caption: c.found ? `搜到的里 ${pct(c.opened, c.found)} 被打开、${pct(c.cited, c.found)} 被引用` : "这段时间没被搜到过" }];
}));
/** Recording started inside the period (or has not started): the counts before it are not there. */
const observed = computed(() => {
  const f = funnel.value;
  if (!f) return "";
  if (!f.observation.firstAt) return "还没有检索记录：回答时的检索从这一版起才记下，之后这里才有数。";
  const first = f.observation.firstAt.slice(0, 10);
  return first > props.from ? `检索从 ${first} 起才有记录，之前的日子不算在“被搜到”里。` : "";
});
const anyKnowledge = computed(() => charts.value.length > 0);

// ---- written over 14 days ago, never returned by a search
const never = computed(() => kinds.value.map(([kind, label]) => ({ kind, label, n: funnel.value?.byKind[kind].neverFound ?? 0 })).filter((k) => k.n));
const neverTotal = computed(() => never.value.reduce((n, k) => n + k.n, 0));
const neverOpen = ref(false);
const neverKind = ref<Kind | "">("");
const neverRows = computed(() => (funnel.value?.neverFound ?? []).filter((r) => kinds.value.some(([k]) => k === r.kind) && (!neverKind.value || r.kind === neverKind.value)));
watch(() => props.kind, () => { neverKind.value = ""; });
const listedNever = computed(() => (funnel.value?.neverFound ?? []).filter((r) => kinds.value.some(([k]) => k === r.kind)).length);
function pageLink(ref: string) {
  const t = askTargetOf(ref);
  return t?.kind === "page" ? `/wiki/${encodeURIComponent(t.space)}/${t.slug.split("/").map(encodeURIComponent).join("/")}` : null;
}
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
function placeOf(ref: string) {
  const t = askTargetOf(ref);
  return t?.kind === "page" ? spaceName(t.space) : "";
}

// ---- 补问法: the same editor as on the page or the memory, in a sheet beside the list
const asking = ref<{ row: NeverFound; loaded: Loaded | null; error: string } | null>(null);
async function addAsks(row: NeverFound) {
  const t = askTargetOf(row.ref);
  if (!t) return;
  asking.value = { row, loaded: null, error: "" };
  try {
    const loaded = await loadAsks(t);
    if (asking.value?.row === row) asking.value.loaded = loaded;
  } catch (e) {
    if (asking.value?.row === row) asking.value.error = (e as Error).message;
  }
}
const editor = ref<InstanceType<typeof AsksEditor>>();
watch(() => asking.value?.loaded, (l) => { if (l && !l.asks.length) setTimeout(() => editor.value?.edit()); });
function asked(asks: string[]) {
  if (asks.length) toast("下次有人这么问就能搜到了", "ok");
}

// ---- searches after which nothing was opened (the owner's)
const missOpen = ref(false);
const outcomeLabel: Record<string, string> = { unfinished: "没做完", handed_over: "交给了别人", unclear: "说不清", done: "做完了" };
function taskMarks(t: Task) {
  return [t.outcome !== "done" ? outcomeLabel[t.outcome] ?? t.outcome : "", t.corrections ? "被更正过" : "", t.supplements ? "要对方补充过" : ""].filter(Boolean);
}
const summary = computed(() => misses.value?.summary);
</script>

<template>
  <div class="funnel">
    <Skeleton v-if="loading" :rows="4" />
    <p v-else-if="error" class="err" role="alert">检索漏斗没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <template v-else-if="funnel">
      <div class="part">
        <div class="part-head">
          <h4>检索漏斗</h4>
          <HelpText>回答时搜了什么、返回的前十条里后来打开和引用了哪些。按现有的页面、记忆、口径条目各算一遍：被搜到是这段时间出现在某次检索的前十条里，被打开是之后读了它，被引用是回答里写了它的引用。助手可以直接引用搜索片段，所以被引用有时比被打开多。</HelpText>
        </div>
        <p v-if="observed" class="note muted small">{{ observed }}</p>
        <div v-if="anyKnowledge" class="charts">
          <div v-for="c in charts" :key="c.kind" class="chart">
            <RankBars :title="c.title" :labels="c.labels" :series="c.series" :extras="c.extras" :caption="c.caption" unit="个" :table="false" />
          </div>
        </div>
        <p v-else class="muted small">这个范围里还没有页面、记忆或口径条目。</p>
      </div>

      <div v-if="anyKnowledge" class="part">
        <div class="part-head">
          <h4>写成超过 14 天，从没被搜到过</h4>
          <HelpText>从开始记检索起，一次都没出现在检索前十条里的。多半是写得偏、换个说法就搜不到：给它补几条“别人会怎么问”，或者看看要不要并进别的页。</HelpText>
        </div>
        <p v-if="!neverTotal" class="muted small">没有：写成两周以上的都被搜到过。</p>
        <template v-else>
          <p class="never-line">
            <span v-for="k in never" :key="k.kind" class="never-count"><strong>{{ k.n.toLocaleString("zh-CN") }}</strong> 个{{ k.label }}</span>
            <button type="button" class="linkish" :aria-expanded="neverOpen" @click="neverOpen = !neverOpen">{{ neverOpen ? "收起" : "列出来" }}</button>
          </p>
          <div v-if="neverOpen" class="list-wrap">
            <div v-if="never.length > 1" class="kind-chips" role="group" aria-label="只看一类">
              <button type="button" class="chip" :aria-pressed="!neverKind" @click="neverKind = ''">全部</button>
              <button v-for="k in never" :key="k.kind" type="button" class="chip" :aria-pressed="neverKind === k.kind" @click="neverKind = k.kind">{{ k.label }}</button>
            </div>
            <ul class="rows">
              <li v-for="r in neverRows" :key="r.ref" class="row-line">
                <span class="badge">{{ kindName[r.kind] }}</span>
                <span class="row-main">
                  <router-link v-if="pageLink(r.ref)" :to="pageLink(r.ref)!" class="row-title ellipsis" :title="r.title">{{ r.title }}</router-link>
                  <button v-else-if="r.kind === 'memory'" type="button" class="row-title linkish ellipsis" :title="r.title" @click="openCitation({ kind: 'memory', id: r.ref.slice(4) })">{{ r.title }}</button>
                  <router-link v-else :to="`/sources/${encodeURIComponent(r.ref.slice(4))}`" class="row-title ellipsis" :title="r.title">{{ r.title }}</router-link>
                  <span class="muted small">{{ [placeOf(r.ref), `写于 ${fmtTime(r.writtenAt, false)}`].filter(Boolean).join(" · ") }}</span>
                </span>
                <button v-if="r.kind !== 'definition'" type="button" class="btn ghost sm" @click="addAsks(r)">补问法</button>
              </li>
            </ul>
            <p v-if="listedNever < neverTotal" class="muted small">只列出写得最早的 {{ listedNever }} 个。</p>
          </div>
        </template>
      </div>

      <div v-if="owner && summary" class="part">
        <div class="part-head">
          <h4>搜了，什么都没打开</h4>
          <HelpText>回答时检索之后，返回的结果一条都没读、也没读别的。可能是搜偏了、库里没有，也可能是片段已经够用：这里是待核查的线索，不能直接当作检索失败。</HelpText>
        </div>
        <p v-if="!summary.searches" class="muted small">这段时间还没有回答时的检索记录。</p>
        <template v-else>
          <p class="miss-line">
            {{ summary.searches.toLocaleString("zh-CN") }} 次检索里有 <strong>{{ summary.unopened.toLocaleString("zh-CN") }}</strong> 次（{{ summary.unopenedRate === null ? "—" : `${Math.round(summary.unopenedRate * 100)}%` }}）之后什么都没打开；{{ summary.runs }} 轮回答里 {{ summary.unopenedRuns }} 轮整轮没打开过任何结果。
            <template v-if="summary.tasks.total">这些整轮没打开的回答对应 {{ summary.tasks.total }} 件事：{{ summary.tasks.unfinished }} 件没做完、{{ summary.tasks.corrected }} 件被更正过、{{ summary.tasks.supplement }} 件要对方补充过。</template>
          </p>
          <button v-if="misses?.candidates.length" type="button" class="linkish" :aria-expanded="missOpen" @click="missOpen = !missOpen">{{ missOpen ? "收起" : `看最近 ${misses.candidates.length} 次检索` }}</button>
          <ul v-if="missOpen && misses" class="rows">
            <li v-for="c in misses.candidates" :key="c.id" class="row-line miss">
              <span class="row-main">
                <span class="query" :title="c.query">{{ c.query }}</span>
                <span class="muted small">
                  <span :title="fmtTime(c.at)">{{ relTime(c.at) }}</span> ·
                  <router-link :to="`/runs/${encodeURIComponent(c.runId)}`">这次运行</router-link>
                  <span v-if="c.wholeRun" class="badge warn whole">整轮没打开</span>
                </span>
                <span v-for="t in c.tasks" :key="t.id" class="task small">
                  <span class="muted">事：</span><span class="task-title" :title="t.title">{{ t.title }}</span>
                  <span v-for="m in taskMarks(t)" :key="m" class="badge" :class="{ warn: m !== '做完了' }">{{ m }}</span>
                </span>
              </span>
            </li>
          </ul>
        </template>
      </div>
    </template>

    <SideSheet v-if="asking" label="补问法" tag="补问法" @close="asking = null">
      <template #head><strong class="ellipsis sheet-title" :title="asking.row.title">{{ asking.row.title }}</strong></template>
      <div class="sheet-body">
        <p class="muted small">写几种别人会怎么问到这{{ asking.row.kind === "page" ? "页" : "条" }}的说法：症状、别称、口语都行，要能由正文回答。只改检索用的说法，正文{{ asking.row.kind === "memory" ? "和版本" : "" }}不变。</p>
        <p v-if="asking.error" class="err" role="alert">{{ asking.error }}</p>
        <Skeleton v-else-if="!asking.loaded" :rows="3" />
        <AsksEditor v-else ref="editor" :asks="asking.loaded.asks" :title="asking.loaded.title" :limit="asking.loaded.limit" editable :save="asking.loaded.save" @saved="asked" />
        <router-link v-if="pageLink(asking.row.ref)" class="small" :to="pageLink(asking.row.ref)!">打开这页</router-link>
      </div>
    </SideSheet>
  </div>
</template>

<style scoped>
.funnel {
  display: grid;
  gap: 28px;
  min-width: 0;
}
.part {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.part-head {
  display: grid;
  gap: 4px;
  max-width: 56em;
}
.part-head h4 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}
.note,
.never-line,
.miss-line {
  margin: 0;
  max-width: 56em;
  line-height: 1.7;
}
.charts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 28px;
}
.chart {
  min-width: 0;
}
.never-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 16px;
}
.never-count strong {
  font-size: 18px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  margin-right: 2px;
}
.linkish {
  font: inherit;
  font-size: 13px;
  color: var(--accent);
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  width: fit-content;
  max-width: 100%;
  text-align: left;
}
.linkish:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.list-wrap {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.kind-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.chip {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  background: none;
  color: var(--ink-2);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.chip:hover {
  background: var(--hover);
}
.chip[aria-pressed="true"] {
  background: var(--sunken);
  color: var(--ink);
  font-weight: 600;
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
  max-width: 760px;
}
.row-line {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.row-line.miss {
  align-items: flex-start;
}
.row-main {
  flex: 1;
  display: grid;
  gap: 2px;
  min-width: 0;
}
.row-title {
  font-size: 14px;
  color: var(--ink);
}
.ellipsis {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 100%;
}
.query {
  font-size: 14px;
  overflow-wrap: anywhere;
}
.whole {
  margin-left: 6px;
}
.task {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 6px;
  min-width: 0;
}
.task-title {
  min-width: 0;
  overflow-wrap: anywhere;
}
.err {
  color: var(--danger);
  font-size: 13px;
  margin: 0;
}
.sheet-title {
  min-width: 0;
}
.sheet-body {
  display: grid;
  gap: 12px;
}
.sheet-body p {
  margin: 0;
}
</style>

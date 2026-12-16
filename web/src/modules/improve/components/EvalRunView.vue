<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { aiLine } from "../../agent/lib/model-names";
import { get } from "../../../api";
import { HEALTH, LIVE_NOTE, RESULT, RUN_STATUS, VERDICT, liveLine, pct, resolvedText, took, type Compare, type CompareRow, type EvalDetail, type EvalRow, type ResultView } from "../lib/evals";
import { relTime } from "../../../store";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/**
 * One evaluation: each configuration's totals, then case by case. With two or more configurations
 * two of them are set against each other — who answered better and on which rubric points — always
 * inside this one evaluation: its configurations ran at the same time on the same library.
 */
const props = defineProps<{ id: string }>();
const emit = defineEmits<{ back: []; openCase: [id: string] }>();

const detail = ref<EvalDetail | null>(null);
const compare = ref<Compare | null>(null);
const failed = ref("");
const a = ref("A");
const b = ref("B");
const only = ref<"all" | "differ">("all");
const open = ref(new Set<string>());
let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  const mine = ++seq;
  try {
    const d = await get<EvalDetail>(`/api/evals/runs/${props.id}`);
    if (mine !== seq) return;
    detail.value = d;
    failed.value = "";
    if (d.configs.length >= 2) {
      if (!d.configs.some((c) => c.key === a.value)) a.value = d.configs[0].key;
      if (!d.configs.some((c) => c.key === b.value) || b.value === a.value) b.value = d.configs.find((c) => c.key !== a.value)!.key;
      const c = await get<Compare>(`/api/evals/runs/${props.id}/compare?a=${a.value}&b=${b.value}`);
      if (mine !== seq) return;
      compare.value = c;
    } else compare.value = null;
    clearTimeout(timer);
    if (d.status === "queued" || d.status === "running") timer = setTimeout(load, 4000);
  } catch (e) {
    if (mine === seq) failed.value = (e as Error).message;
  }
}
watch(() => props.id, () => { detail.value = null; compare.value = null; open.value = new Set(); void load(); }, { immediate: true });
onBeforeUnmount(() => {
  seq++;
  clearTimeout(timer);
});
function pick(side: "a" | "b", key: string) {
  const other = side === "a" ? b : a;
  const mine = side === "a" ? a : b;
  // Choosing the other side's configuration swaps the two.
  if (key === other.value) other.value = mine.value;
  mine.value = key;
  void load();
}

type Line = { row: EvalRow; cmp: CompareRow | null };
const lines = computed<Line[]>(() => {
  const d = detail.value;
  if (!d) return [];
  const byCase = new Map((compare.value?.rows ?? []).map((r) => [r.caseId, r]));
  const all = d.rows.filter((r) => Object.keys(r.results).length).map((row) => ({ row, cmp: byCase.get(row.caseId) ?? null }));
  return only.value === "differ" ? all.filter((l) => l.cmp?.better === "a" || l.cmp?.better === "b") : all;
});
const waiting = computed(() => (detail.value ? detail.value.cases - detail.value.rows.filter((r) => Object.keys(r.results).length).length : 0));
const shownKeys = computed(() => (detail.value && detail.value.configs.length >= 2 ? [a.value, b.value] : (detail.value?.configs ?? []).map((c) => c.key)));
const label = (key: string) => detail.value?.configs.find((c) => c.key === key)?.label ?? key;
const health = (row: EvalRow) => Object.values(row.results).reduce((worst, r) => (r.health === "drifted" || worst === "drifted" ? "drifted" : r.health === "frozen" || worst === "frozen" ? "frozen" : "stable"), "stable");
const healthNote = (row: EvalRow) => Object.values(row.results).find((r) => r.healthNote)?.healthNote ?? "";
const betterText = (c: CompareRow | null) => (!c || c.better === null ? "" : c.better === "tie" ? "持平" : `${c.better === "a" ? a.value : b.value} 更好`);
const resultText = (r: ResultView | undefined) => (!r ? "—" : r.status === "done" ? (r.score === null ? "没有要点可判" : `要点 ${pct(r.score)}`) : RESULT[r.status] ?? r.status);
function toggle(id: string) {
  const next = new Set(open.value);
  if (!next.delete(id)) next.add(id);
  open.value = next;
}
const configs = computed(() => detail.value?.summary?.configs ?? []);
const anyResolution = computed(() => configs.value.some((c) => c.resolutionCases));
const anyLive = computed(() => configs.value.some((c) => c.live));
/** "答了 3 轮": shown for multi-turn answers, and whenever the reaching of the reference was judged (then with 第几轮查到). */
const roundsShown = (r: ResultView | undefined) => !!r && ((!!r.turns && r.turns > 1) || !!r.resolutionChecked);
const liveTitle = (r: ResultView) => [...(r.live ?? []).map(liveLine), LIVE_NOTE].join("\n");
const options = computed(() => (detail.value?.configs ?? []).map((c) => ({ value: c.key, label: `${c.key} · ${c.label}` })));
</script>

<template>
  <div class="rv">
    <div class="rv-head">
      <button type="button" class="btn ghost sm" @click="emit('back')">← 全部评测</button>
      <span class="spacer" />
      <RouterLink v-if="detail?.runId" class="small" :to="`/runs/${detail.runId}`">运行记录</RouterLink>
    </div>
    <Skeleton v-if="!detail && !failed" :rows="5" />
    <p v-else-if="failed" class="muted small">{{ failed }}</p>
    <template v-else-if="detail">
      <h3>{{ detail.title }}</h3>
      <p class="muted small">
        <span class="badge" :class="{ ok: detail.status === 'done', danger: detail.status === 'failed', warn: detail.status === 'running' || detail.status === 'queued' }">{{ RUN_STATUS[detail.status] ?? detail.status }}</span>
        {{ relTime(detail.createdAt) }} · {{ detail.cases }} 题<template v-if="waiting"> · 还有 {{ waiting }} 题没跑到</template><template v-if="detail.summary?.drifted"> · {{ detail.summary.drifted }} 题已经漂了，没计分</template>
        <template v-if="detail.judge.profile"> · 评判：{{ aiLine({ profile: detail.judge.profile, model: detail.judge.model }) }}<template v-if="detail.judge.sameFamily">（和被测的是同一家模型，可能偏向同类回答）</template></template>
      </p>
      <p v-if="detail.summary?.error" class="warn small">{{ detail.summary.error }}</p>

      <div class="table-wrap">
        <table class="totals">
          <thead>
            <tr><th>配置</th><th>要点达成</th><th v-if="anyResolution" title="有参考答案的多轮题里，各轮重答中查到参考结论的题占多少；平均轮次只算查到的题">查到率</th><th>跑完</th><th title="重答时想做、但原来那次没做过的外部查询：只会得到“当时没有这份数据”">当时没有数据的查询</th><th v-if="anyLive" :title="LIVE_NOTE">实时查询</th><th>用了冻结副本</th><th>总用时</th></tr>
          </thead>
          <tbody>
            <tr v-for="c in detail.summary?.configs ?? []" :key="c.key">
              <td><strong>{{ c.key }}</strong> {{ c.label }}</td>
              <td>{{ c.scored ? `${pct(c.mean)}（${c.scored} 题）` : "—" }}</td>
              <td v-if="anyResolution">{{ c.resolutionCases ? `${pct(c.resolutionRate)}（${c.resolutionCases} 题）` : "—" }}<template v-if="typeof c.meanResolvedAt === 'number'"><br /><span class="muted">平均第 {{ c.meanResolvedAt }} 轮</span></template></td>
              <td>{{ c.done }}<template v-if="c.failed"> · {{ c.failed }} 题没跑完</template><template v-if="c.void"> · {{ c.void }} 题作废</template></td>
              <td>{{ c.misses || "—" }}</td>
              <td v-if="anyLive" :title="c.live ? LIVE_NOTE : ''">{{ c.live ? `${c.live} 次` : "—" }}</td>
              <td>{{ c.frozen ? `${c.frozen} 题` : "—" }}</td>
              <td>{{ took(c.ms) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="detail.configs.length >= 2" class="pick">
        <span class="small">对照</span>
        <UiSelect :model-value="a" size="sm" width="200px" aria-label="对照的第一个配置" :options="options" @update:model-value="(v) => pick('a', String(v))" />
        <span class="muted small">和</span>
        <UiSelect :model-value="b" size="sm" width="200px" aria-label="对照的第二个配置" :options="options" @update:model-value="(v) => pick('b', String(v))" />
        <span v-if="compare" class="tally small">{{ compare.a.key }} 更好 {{ compare.tally.a }} 题 · 持平 {{ compare.tally.tie }} 题 · {{ compare.b.key }} 更好 {{ compare.tally.b }} 题<template v-if="compare.tally.none"> · {{ compare.tally.none }} 题没比出来</template></span>
        <span class="spacer" />
        <button type="button" class="btn ghost sm" :aria-pressed="only === 'differ'" @click="only = only === 'differ' ? 'all' : 'differ'">{{ only === "differ" ? "看全部题" : "只看分出高下的" }}</button>
      </div>
      <p v-if="anyLive" class="muted small">有配置用了实时查询：插件允许的只读命令在重答时现查，结果可能包含提问之后的数据。</p>
      <p v-if="detail.configs.length >= 2" class="muted small">这几个配置是同一时间在同一份知识库上跑的，可以互相比。别拿它们和另一天的评测比分数：要和旧配置比，把旧配置放进同一次评测再跑。</p>

      <p v-if="!lines.length" class="muted small">{{ waiting ? "还没有跑完的题。" : "没有分出高下的题。" }}</p>
      <VirtualList v-else :items="lines" :item-key="(l) => l.row.caseId" :estimate="88">
        <template #default="{ item: l }">
          <div class="line">
            <div class="line-head">
              <span v-if="betterText(l.cmp)" class="badge" :class="{ accent: l.cmp?.better === 'a' || l.cmp?.better === 'b' }">{{ betterText(l.cmp) }}</span>
              <button type="button" class="linkish q" :disabled="l.row.deleted" :title="l.row.deleted ? '这道题已经从评测集删掉' : '打开这道题'" @click="emit('openCase', l.row.caseId)">{{ l.row.title }}</button>
            </div>
            <div class="muted small scores">
              <span v-for="k in shownKeys" :key="k"><strong>{{ k }}</strong> {{ resultText(l.row.results[k]) }}<template v-if="roundsShown(l.row.results[k])"><template v-if="l.row.results[k].turns"> · 答了 {{ l.row.results[k].turns }} 轮</template><template v-if="resolvedText(l.row.results[k])"> · <span :class="typeof l.row.results[k].resolvedAt === 'number' ? 'ok' : 'warn'">{{ resolvedText(l.row.results[k]) }}</span></template></template><template v-if="l.row.results[k]?.misses.length"> · {{ l.row.results[k].misses.length }} 次查询当时没有数据</template><template v-if="l.row.results[k]?.live?.length"> · <span class="badge live" tabindex="0" :title="liveTitle(l.row.results[k])">实时查询 {{ l.row.results[k].live!.length }} 次</span></template></span>
              <span class="badge" :class="{ warn: health(l.row) === 'drifted', accent: health(l.row) === 'frozen' }" :title="healthNote(l.row)">{{ HEALTH[health(l.row)] }}</span>
              <span v-if="l.cmp?.by === 'score'">按要点分数比</span>
            </div>
            <p v-if="l.cmp?.reason" class="small reason">{{ l.cmp.reason }}</p>
            <ul v-if="l.cmp?.points.length" class="points small">
              <li v-for="p in l.cmp.points" :key="p.id">
                <span>要点「{{ p.text }}」：{{ a }} {{ VERDICT[p.a] }}，{{ b }} {{ VERDICT[p.b] }}</span>
                <span class="muted">{{ a }}：{{ p.aReason || "—" }}；{{ b }}：{{ p.bReason || "—" }}</span>
              </li>
            </ul>
            <p v-if="health(l.row) === 'drifted' && healthNote(l.row)" class="muted small reason">{{ healthNote(l.row) }}</p>
            <button type="button" class="btn ghost sm more" :aria-expanded="open.has(l.row.caseId)" @click="toggle(l.row.caseId)">{{ open.has(l.row.caseId) ? "收起回答" : "看回答和逐条要点" }}</button>
            <div v-if="open.has(l.row.caseId)" class="answers" :class="{ two: shownKeys.length === 2 }">
              <div v-for="k in shownKeys" :key="k" class="answer">
                <div class="small"><strong>{{ k }}</strong> {{ label(k) }} <RouterLink v-if="l.row.results[k]?.runId" class="muted" :to="`/runs/${l.row.results[k].runId}`">这次重答</RouterLink></div>
                <template v-if="l.row.results[k]">
                  <p v-if="l.row.results[k].error" class="warn small">{{ l.row.results[k].error }}</p>
                  <ul v-if="l.row.results[k].points.length" class="points small">
                    <li v-for="p in l.row.results[k].points" :key="p.id"><span :class="{ ok: p.verdict === 'met', warn: p.verdict === 'missed' }">{{ VERDICT[p.verdict] }}</span> {{ p.text }}<span v-if="p.reason" class="muted">（{{ p.reason }}）</span></li>
                  </ul>
                  <Markdown v-if="l.row.results[k].answer" :source="l.row.results[k].answer" compact />
                  <div v-if="l.row.results[k].live?.length" class="live-list small">
                    <span class="warn">实时查询 · 可能包含提问之后的数据</span>
                    <code v-for="(c, i) in l.row.results[k].live" :key="i">{{ liveLine(c) }}</code>
                  </div>
                  <p v-if="l.row.results[k].misses.length" class="muted small">当时没有数据的查询：{{ l.row.results[k].misses.slice(0, 5).map((m) => `${m.name} ${m.args}`).join("；") }}</p>
                </template>
                <p v-else class="muted small">还没跑到。</p>
              </div>
            </div>
          </div>
        </template>
      </VirtualList>
    </template>
  </div>
</template>

<style scoped>
.rv {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.rv p,
.rv ul {
  margin: 0;
  max-width: none;
}
.rv-head,
.pick {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.warn {
  color: var(--warn);
}
.ok {
  color: var(--ok);
}
.table-wrap {
  overflow-x: auto;
  min-width: 0;
}
.totals {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.totals th,
.totals td {
  padding: 6px 10px 6px 0;
  border-bottom: 1px solid var(--line);
  text-align: left;
  vertical-align: top;
}
.totals th {
  font-weight: 500;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}
.totals td:first-child {
  min-width: 160px;
  overflow-wrap: anywhere;
}
.tally {
  font-weight: 600;
}
.badge.live {
  background: var(--warn-soft);
  color: var(--warn);
  cursor: help;
}
.live-list {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.live-list code {
  overflow-wrap: anywhere;
  word-break: break-all;
  white-space: normal;
}
.line {
  display: grid;
  gap: 4px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.line-head {
  display: flex;
  gap: 8px;
  align-items: baseline;
  min-width: 0;
}
.line-head .badge {
  flex: none;
}
.q {
  min-width: 0;
  text-align: left;
  color: inherit;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.linkish {
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  cursor: pointer;
}
.linkish:hover:not(:disabled) {
  text-decoration: underline;
}
.linkish:disabled {
  cursor: default;
}
.scores {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  min-width: 0;
}
.reason {
  overflow-wrap: anywhere;
}
.points {
  display: grid;
  gap: 4px;
  padding-left: 18px;
  overflow-wrap: anywhere;
}
.points li > span {
  display: block;
}
.answer .points li > span {
  display: inline;
}
.more {
  justify-self: start;
}
.answers {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.answers.two {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.answer {
  display: grid;
  gap: 6px;
  align-content: start;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
@media (max-width: 760px) {
  .answers.two {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>

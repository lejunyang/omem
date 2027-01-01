<script setup lang="ts">
/**
 * The work files behind the metrics (GET /api/metrics/files) as one line of small links — 数据源目录 ·
 * 数据口径 · 观测计划 · 采集记录 · 报表. Definitions open in the current Wiki. Item subsets and files
 * outside the Wiki stay grouped by space and system here. A report opens in
 * the drawer, its ```chart blocks drawn. `item`: the files of that item and those under it.
 * Esc (or the backdrop) closes the report first, then the drawer; the focus goes back to the link.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { accessKey, capAnywhere, capIn, featureOn, kindOn } from "../../../lib/caps";
import { get } from "../../../api";
import { state } from "../../../store";
import { fmt } from "../../../lib/time";
import UiSelect from "../../../ui/UiSelect.vue";
import { definitionGaps as gaps, type DataFile, type DefinitionGap } from "../lib/metrics";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import VirtualList from "../../../ui/VirtualList.vue";

const props = defineProps<{ item?: string }>();
const emit = defineEmits<{ count: [n: number] }>();
const files = ref<DataFile[]>([]);
let seq = 0;
async function load() {
  const n = ++seq, space = state.space, item = props.item;
  files.value = [];
  close();
  if (!featureOn("metrics") || !capAnywhere("metrics.view") || !capAnywhere("sources.view")) return;
  if (!item && (!space || !capIn("metrics.view", space) || !capIn("sources.view", space))) return;
  const params: Record<string, string> = item ? { item } : { space };
  const r = await get<DataFile[]>(`/api/metrics/files?${new URLSearchParams(params)}`).catch(() => [] as DataFile[]);
  if (n !== seq) return;
  files.value = r.filter(f => (!!item || f.spaceId === space) && capIn("metrics.view", f.spaceId) && capIn("sources.view", f.spaceId));
  emit("count", files.value.length);
}

type Kind = "definition" | "plan" | "note" | "report";
const catalog = computed(() => (props.item ? null : files.value.find((f) => f.kind === "catalog") ?? null));
const of = (k: Kind) => files.value.filter((f) => f.kind === k);
const KIND: Record<Kind, string> = { definition: "口径条目", plan: "观测计划", note: "采集记录", report: "报表" };
const canOpenWiki = (space: string) => featureOn("wiki", "pages") && kindOn("sources") && featureOn("metrics", "definitions") && capIn("wiki.view", space);
const directory = (space: string) => `#/wiki/${encodeURIComponent(space)}/~definitions`;
const definitionHref = (f: DataFile) => !f.restricted && canOpenWiki(f.spaceId)
  ? `${directory(f.spaceId)}?source=${encodeURIComponent(f.id)}` : `#/sources/${encodeURIComponent(f.id)}`;
const wikiCount = computed(() => !props.item && canOpenWiki(state.space) ? of("definition").filter(f => !f.restricted).length : 0);
const bySpace = computed(() => {
  const groups = new Map<string, DataFile[]>();
  for (const f of of("definition")) {
    if (wikiCount.value && !f.restricted) continue;
    if (!groups.has(f.spaceId)) groups.set(f.spaceId, []);
    groups.get(f.spaceId)!.push(f);
  }
  return groups;
});
const selectedSpace = ref("");
const records = computed(() => bySpace.value.get(selectedSpace.value) ?? []);
const links = computed(() => (["plan", "note", "report"] as Kind[]).filter((k) => of(k).length).map((k) => ({ kind: k, label: KIND[k], n: of(k).length })));
const query = ref(""), pendingOnly = ref(false);
const gap = ref<DefinitionGap | "">("");
const gapOptions = computed(() => {
  const list = records.value;
  const options = (Object.keys(gaps) as DefinitionGap[]).map(value => ({
    value, label: gaps[value] + " " + list.filter(f => f.layout?.gaps.includes(value)).length,
  }));
  return [{ value: "" as const, label: "全部写法 " + list.length }, ...options];
});
const textGap = (file: DataFile) => file.layout?.gaps.map(k => gaps[k]).join(" · ");
const counts = (file: DataFile) => {
  const l = file.layout;
  if (!l) return "";
  return [l.fields && l.fields + " 个字段", l.uses && l.uses + " 种用途", l.questions && l.questions + " 条问法",
    l.rows && l.mapped + "/" + l.rows + " 行含用途、问法和依据"].filter(Boolean).join(" · ");
};
const issues = { short: "缺少完整表名", multiple: "可能写了多张表", duplicate: "完整表名重复", shared: "短名或别名重合" };
const pending = (f: DataFile) => f.nameIssues?.some(issue => issue !== "shared");
const spaceName = (id: string) => state.spaces.find(s => s.id === id)?.name ?? id;
const pendingCount = computed(() => records.value.filter(pending).length);
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》\s]/g, "");
const definitions = computed(() => {
  const term = normalize(query.value);
  const list = records.value.filter(f => (!pendingOnly.value || pending(f)) &&
    (!gap.value || f.layout?.gaps.includes(gap.value)) && (!term || [
      f.title, f.path, f.tableName, f.system, spaceName(f.spaceId), ...(f.aliases ?? []), ...(f.layout?.examples ?? []),
    ].some(n => n && normalize(n).includes(term))));
  const exact = term.includes(".") ? list.filter(f => f.tableName === term) : [];
  const groups = new Map<string, DataFile[]>();
  for (const f of exact.length ? exact : list) {
    const key = f.system || "其他";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, "zh")).flatMap(([system, files]) =>
    files.sort((a, b) => (a.tableName || a.title).localeCompare(b.tableName || b.title, "zh"))
      .map((file, i) => ({ file, system: i === 0 ? system : "", count: files.length,
        example: file.layout?.examples.find(s => term && normalize(s).includes(term)) ?? file.layout?.examples[0] })));
});
const day = (iso: string) => fmt(iso, { month: "numeric", day: "numeric" });

const open = ref<Kind | null>(null);
const panel = ref<HTMLElement>();
let opener: HTMLElement | null = null;
function show(k: Kind, space = "") {
  selectedSpace.value = space;
  opener = document.activeElement as HTMLElement | null;
  query.value = "";
  pendingOnly.value = false;
  gap.value = "";
  open.value = k;
  report.value = null;
  if (k === "report" && of("report").length === 1) void openReport(of("report")[0]);
  void nextTick(() => panel.value?.focus());
}
function close() {
  open.value = null;
  report.value = null;
  opener?.focus?.();
  opener = null;
}

// ---- a report: a work file whose ```chart blocks the Markdown draws
const report = ref<DataFile | null>(null);
const reportText = ref<string | null>(null);
let reportSeq = 0;
async function openReport(f: DataFile) {
  report.value = f;
  reportText.value = null;
  const n = ++reportSeq;
  const r = await get<{ text: string }>(`/api/sources/${encodeURIComponent(f.id)}`).catch((e) => ({ text: `读不出这份报表：${(e as Error).message}` }));
  if (n === reportSeq && report.value?.id === f.id) reportText.value = r.text;
}
function back() {
  report.value = null;
  if (of("report").length === 1 && open.value === "report") close();
}
function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented || !open.value) return;
  e.preventDefault();
  if (report.value && !(open.value === "report" && of("report").length === 1)) report.value = null;
  else close();
}
watch([() => props.item, () => state.space, accessKey], load, { immediate: true, flush: "sync" });
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => { ++seq; ++reportSeq; window.removeEventListener("keydown", onKey); });
</script>

<template>
  <nav v-if="catalog || wikiCount || bySpace.size || links.length" class="files" aria-label="指标背后的资料">
    <a v-if="catalog" :href="`#/sources/${catalog.id}`" :title="`哪个系统有哪类数据、怎么查 · ${day(catalog.updatedAt)} 更新`">数据源目录</a>
    <a v-if="wikiCount" :href="directory(state.space)">{{ spaceName(state.space) }} · 数据口径 <span class="n">{{ wikiCount }}</span></a>
    <button v-for="[space, group] in bySpace" :key="space" type="button" class="link" :aria-expanded="open === 'definition' && selectedSpace === space" @click="show('definition', space)">
      {{ spaceName(space) }} · {{ wikiCount ? "受限口径" : "数据口径" }} <span class="n">{{ group.length }}</span>
    </button>
    <button v-for="l in links" :key="l.kind" type="button" class="link" :aria-expanded="open === l.kind" @click="show(l.kind)">{{ l.label }} <span class="n">{{ l.n }}</span></button>
  </nav>
  <Teleport to="body">
    <template v-if="open">
      <div class="scrim" @click="close" />
      <aside ref="panel" class="sheet" :class="{ wide: !!report }" role="dialog" :aria-label="report ? `报表：${report.title}` : KIND[open]" tabindex="-1">
        <header>
          <button v-if="report && !(open === 'report' && of('report').length === 1)" type="button" class="btn ghost sm" @click="back"><Icon name="left" :size="14" />{{ KIND[open] }}</button>
          <strong v-else>{{ report ? report.title : open === 'definition' ? spaceName(selectedSpace) + ' · 数据口径' : KIND[open] }}</strong>
          <span class="grow" />
          <a v-if="report" class="btn ghost sm" :href="`#/sources/${report.id}`" @click="close">打开材料</a>
          <button type="button" class="btn ghost sm icon" aria-label="关闭" @click="close"><Icon name="x" :size="16" /></button>
        </header>
        <div v-if="open === 'definition'" class="filters">
          <input v-model="query" type="search" class="input" aria-label="筛选口径条目" placeholder="搜表名、别名、路径或示例问法" />
          <div class="review">
            <UiSelect v-model="gap" :options="gapOptions" aria-label="按写法筛选" width="150px" size="sm" />
            <button type="button" class="btn sm" :aria-pressed="pendingOnly" @click="pendingOnly = !pendingOnly">表名待核实 {{ pendingCount }}</button>
            <span class="muted small" role="status">显示 {{ definitions.length }} 份</span>
          </div>
          <p class="muted small">按原文检查写法。打开条目，核对业务含义和适用范围。</p>
        </div>
        <div class="body">
          <template v-if="report">
            <p class="muted small mono" :title="report.path">{{ report.path }} · {{ day(report.updatedAt) }}</p>
            <Skeleton v-if="reportText === null" variant="text" :rows="6" />
            <Markdown v-else class="prose" :source="reportText" :space="report.spaceId" />
          </template>
          <template v-else-if="open === 'definition'">
            <p v-if="!definitions.length" class="muted small">{{ pendingOnly && !query && !gap ? "没有待核实的表名" : "没有符合条件的口径条目" }}</p>
            <VirtualList v-else :key="JSON.stringify([query, pendingOnly, gap])" :items="definitions" :item-key="d => d.file.id" :estimate="128" class="group">
              <template #default="{ item: { file: f, system, count, example } }">
                <h3 v-if="system">{{ system }} <span class="n">{{ count }}</span></h3>
                <a class="entry" :href="definitionHref(f)" @click="close">
                  <strong>{{ f.title }}<template v-if="f.tableName && normalize(f.title) !== f.tableName"> · {{ f.tableName }}</template></strong>
                  <span v-if="example" class="example">{{ example }}</span>
                  <span v-if="counts(f)" class="small muted">{{ counts(f) }}</span>
                  <span v-else-if="f.layout === null" class="small muted">有需核对的标注，暂不展示问法</span>
                  <span class="muted small mono" :title="f.path">{{ f.path }}</span>
                  <span class="muted small">{{ f.lastConfirmed ? `${day(f.lastConfirmed)} 确认` : "没写确认日期" }}<template v-if="f.unsettled"> · {{ f.unsettled }} 处待确认</template><template v-if="f.uses"> · 引用 {{ f.uses }} 次</template><template v-if="f.aliases?.length"> · 别名 {{ f.aliases.join("、") }}</template></span>
                  <span v-if="textGap(f)" class="small gaps">{{ textGap(f) }}</span>
                  <span v-if="f.nameIssues?.length" class="small" :class="pending(f) ? 'pending' : 'muted'">{{ f.nameIssues.map(i => issues[i]).join(" · ") }}</span>
                </a>
              </template>
            </VirtualList>
          </template>
          <ul v-else class="list">
            <li v-for="f in of(open)" :key="f.id">
              <button v-if="open === 'report'" type="button" class="name link" @click="openReport(f)">{{ f.title }}</button>
              <a v-else class="name" :href="`#/sources/${f.id}`" @click="close">{{ f.title }}</a>
              <span class="muted small path" :title="f.path">{{ f.path }}</span>
              <time class="muted small">{{ day(f.updatedAt) }}</time>
            </li>
          </ul>
        </div>
      </aside>
    </template>
  </Teleport>
</template>

<style scoped>
.files { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 0; font-size: 13px; color: var(--muted); min-width: 0; }
.files > * + *::before { content: "·" / ""; margin: 0 8px; color: var(--muted); }
.files a, .link { min-width: 0; overflow-wrap: anywhere; color: var(--ink-2); text-decoration: none; }
.link { font: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
.files a:hover, .link:hover { color: var(--ink); text-decoration: underline; text-underline-offset: 3px; }
.files a:focus-visible, .link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
.n { color: var(--muted); font-variant-numeric: tabular-nums; }
.scrim { position: fixed; inset: 0; background: rgba(10, 12, 16, 0.18); z-index: 38; }
.sheet { position: fixed; top: 0; right: 0; bottom: 0; width: min(480px, 100vw); background: var(--panel); border-left: 1px solid var(--line); box-shadow: var(--shadow-lg); z-index: 39; display: flex; flex-direction: column; outline: none; --chart-surface: var(--panel); }
.sheet.wide { width: min(760px, 100vw); }
header { display: flex; align-items: center; gap: 8px; padding: 8px 12px 8px 20px; border-bottom: 1px solid var(--line); min-height: 52px; min-width: 0; }
header strong { font-size: 15px; font-weight: 650; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
header .btn { gap: 4px; }
.grow { flex: 1; }
.body { flex: 1; overflow: auto; padding: 16px 20px 24px; display: grid; gap: 12px; align-content: start; grid-template-columns: minmax(0, 1fr); }
.body > p { margin: 0; }
.mono { font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list { list-style: none; margin: 0; padding: 0; display: grid; }
.list li { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; padding: 8px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.list .name { font-size: 14px; color: var(--ink); text-align: left; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list a.name { text-decoration: none; }
.list .name:hover { text-decoration: underline; text-underline-offset: 3px; }
.list .path { grid-column: 1; font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list time, .list .meta { grid-column: 2; grid-row: 1; white-space: nowrap; }
.filters { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 12px 20px; border-bottom: 1px solid var(--line); }
.filters input { min-width: 0; }
.filters p { margin: 0; }
.review { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.review > span { margin-left: auto; }
.example { font-size: 13px; color: var(--ink-2); line-height: 1.45; }
.gaps { color: var(--ink-2); }
.filters button[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.entry { display: grid; gap: 3px; text-decoration: none; color: var(--ink); font-size: 14px; padding: 10px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; grid-template-columns: minmax(0,1fr); }
.entry strong { font-weight: 550; }
.entry:hover strong { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
.pending { color: var(--warn); }
.group { min-width: 0; }
.group h3 { padding: 8px 0 2px; margin: 0; overflow-wrap: anywhere; font-size: 13px; font-weight: 650; color: var(--ink-2); }
</style>

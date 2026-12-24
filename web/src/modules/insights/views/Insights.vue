<script setup lang="ts">
import { accessKey, capAnywhere, featureOn, moduleOn } from "../../../lib/caps";
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { authUrl, get } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import Icon from "../../../ui/Icon.vue";
import HelpText from "../../../ui/HelpText.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";
import UsageSummary from "../components/UsageSummary.vue";
import { bilingual } from "../../../lib/bilingual";
import MetricsBoard from "../components/MetricsBoard.vue";
import NotifyEffect from "../components/NotifyEffect.vue";
import ServiceHealth from "../components/ServiceHealth.vue";
import MetricFiles from "../components/MetricFiles.vue";
import InsightDrawer from "../components/InsightDrawer.vue";
import SearchFunnel from "../components/SearchFunnel.vue";
import EntryVerdicts from "../components/EntryVerdicts.vue";
import CarriedKnowledge from "../components/CarriedKnowledge.vue";
import PageSources from "../components/PageSources.vue";
import ReportSection from "../components/ReportSection.vue";
import InsightsNav from "../components/InsightsNav.vue";
import InsightsFilters from "../components/InsightsFilters.vue";
import LazyBlock from "../components/LazyBlock.vue";
import OutputCheckInsights from "../components/OutputCheckInsights.vue";
import PairingInsights from "../../chat/components/PairingInsights.vue";
import PersonalSkillsInsights from "../components/PersonalSkillsInsights.vue";
import { activeModules } from "../../index";
import { figure, type LayoutOptions } from "../lib/report-layout";
import { useSectionLoader } from "../lib/report-loader";
import { dayKey, fmt, fromWallDate, timeZone } from "../../../lib/time";
import { runKindLabel, state } from "../../../store";
import type { Component } from "vue";
import type { Overview, SectionInfo } from "../../../../../src/loops/insights/types";

/**
 * The data page (#/insights) opens on usage. The other tabs are 工作指标, the numbers the owner's work is
 * watched by (components/MetricsBoard, the files behind them in the header), and omem 自己, what omem
 * and its bot did. omem 自己 reads its outline first (GET /api/insights/overview: the sections in
 * groups, each one's own filters, the key numbers, the filters' choices), then each section when it
 * comes near the view or is jumped to (GET /api/insights?sections=…, a few in one request), so a
 * section that fails or is slow holds up only itself. A map of the sections stays in view (a column
 * on wide screens, a row of chips on narrow ones) and marks the one being read. Parts with their own
 * data (Pair, 提醒的效果, a module's part, 服务状态, the long-term numbers) mount the same way.
 * The URL keeps the period and filters, each section's own filters (`tokens.by=backend`), the section
 * being read (`section=tokens`) and the open number (`detail`); any number opens its drawer.
 */
type Info = SectionInfo & { client?: undefined };
type Client = { id: string; group: string; title: string; client: "notify" | "pairing" | "output-check" | "slot" | "skills" | "health" | "long"; component?: Component };
type Item = Info | Client;

const route = useRoute(), router = useRouter();
const pageRoot = ref<HTMLElement>();

// ---- the filters live in the URL, so a link reproduces the view
const q = (name: string) => typeof route.query[name] === "string" ? route.query[name] as string : "";
const GLOBAL = ["from", "to", "space", "by", "scene", "profile", "backend", "model", "origin", "bot", "chat", "compare", "housekeeping"];
const query = computed(() => new URLSearchParams(GLOBAL.flatMap(k => q(k) ? [[k, q(k)]] : [])).toString());
/** A section's own filters, `<section>.<key>` in the URL. */
const OWN = /^([a-z][\w-]{0,40})\.([a-z][\w-]{0,40})$/;
function ownParams(id: string): Record<string, string> {
  return Object.fromEntries(Object.entries(route.query).flatMap(([k, v]) => { const m = OWN.exec(k); return m && m[1] === id && typeof v === "string" ? [[m[2], v]] : []; }));
}
const workVisible = computed(() => featureOn("metrics") && capAnywhere("metrics.view"));
const tabs = computed(() => [
  ...(moduleOn("insights") ? [
    { value: "usage", label: bilingual("用量", "Usage") },
    { value: "omem", label: bilingual("omem 自己", "Activity") },
  ] : []),
  ...(workVisible.value ? [{ value: "work", label: bilingual("工作指标", "Work metrics") }] : []),
]);
const tab = computed(() => {
  if (!state.me) return "";
  if (!moduleOn("insights")) return workVisible.value ? "work" : "";
  // A usage link never opens the report drawer, even with filters left over from an old URL.
  if (route.query.scope !== undefined || q("tab") === "usage") return "usage";
  if (q("tab") === "work" || (!q("tab") && q("metric"))) return workVisible.value ? "work" : "usage";
  if (q("tab") === "omem" || q("detail") || q("section") || q("health") ||
      GLOBAL.some(k => !["from", "to"].includes(k) && q(k)) || Object.keys(route.query).some(k => OWN.test(k))) return "omem";
  return "usage";
});
function setTab(value: string) {
  if (tab.value !== value) void router.replace({ path: "/insights", query: { tab: value } });
}
const periods = [{ value: "7", label: "7 天" }, { value: "30", label: "30 天" }, { value: "90", label: "90 天" }, { value: "custom", label: "自定义" }];
const period = computed(() => {
  if (q("period") === "custom") return "custom";
  if (!q("from") && !q("to")) return "30";
  const n = Math.round((Date.parse(q("to")) - Date.parse(q("from"))) / 86400_000) + 1;
  return [7, 30, 90].includes(n) ? String(n) : "custom";
});
function setFilter(name: string, value: unknown) { setFilters({ [name]: value }); }
function setFilters(changes: Record<string, unknown>) {
  const next = { ...route.query }; delete next.detail; delete next.pick;
  for (const [name, value] of Object.entries(changes)) if (value === "" || value === false || value == null) delete next[name]; else next[name] = String(value);
  void router.replace({ path: "/insights", query: next });
}
function today() { return new Intl.DateTimeFormat("sv-SE", { timeZone: overview.value?.timezone ?? timeZone() }).format(new Date()); }
function choosePeriod(value: string) {
  if (value === "custom") { setFilter("period", "custom"); return; }
  const to = today(), from = new Date(Date.parse(to) - (Number(value) - 1) * 86400_000).toISOString().slice(0, 10);
  const next: Record<string, typeof route.query[string]> = { ...route.query, from, to }; delete next.detail; delete next.pick; delete next.period;
  void router.replace({ query: next });
}
const dateValue = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) ? fromWallDate(new Date(`${day}T12:00:00`)).toISOString() : null;
function selectDate(key: string, value: string | null) { if (value) setFilter(key, dayKey(value)); }
const FILTERS = ["space", "backend", "model", "origin", "scene", "profile", "by", "bot", "chat"];
const filterValues = computed(() => Object.fromEntries([...FILTERS, "housekeeping"].map(k => [k, q(k)])));
const activeFilters = computed(() => FILTERS.filter(k => q(k)).length + (q("housekeeping") === "true" ? 1 : 0));
const showFilters = ref(activeFilters.value > 0);
function clearFilters() {
  const next = { ...route.query }; delete next.detail; delete next.pick; delete next.housekeeping;
  for (const k of FILTERS) delete next[k];
  void router.replace({ path: "/insights", query: next });
}
/** A section's own filter: its first choice is the default and leaves the URL. */
function setOwn(info: SectionInfo, key: string, value: string) {
  const next = { ...route.query }; delete next.detail; delete next.pick;
  if (value === info.filters?.find(f => f.key === key)?.choices[0]?.value) delete next[`${info.id}.${key}`]; else next[`${info.id}.${key}`] = value;
  void router.replace({ path: "/insights", query: next });
}
// 导出: a menu next to the filters, closed by a click elsewhere or Esc. It is the whole report, with the page's filters.
const exportOpen = ref(false);
const exportBox = ref<HTMLElement>();
const closeExport = (e: Event) => { if (exportOpen.value && !exportBox.value?.contains(e.target as Node)) exportOpen.value = false; };
const escExport = (e: KeyboardEvent) => { if (e.key === "Escape") exportOpen.value = false; };
document.addEventListener("pointerdown", closeExport);
document.addEventListener("keydown", escExport);
function exportUrl(format: string) { const params = new URLSearchParams(query.value); params.set("format", format); return authUrl(`/api/insights/export?${params}`); }

// ---- the outline first, then each section when it is wanted
const overview = ref<Overview>();
const loading = ref(true), error = ref("");
let seq = 0;
const loader = useSectionLoader(() => query.value, ownParams);
async function loadOverview() {
  const n = ++seq; loading.value = true; error.value = "";
  try { const r = await get<Overview>(`/api/insights/overview?${query.value}`); if (n === seq) overview.value = r; }
  catch (e) { if (n === seq) error.value = (e as Error).message; }
  finally { if (n === seq) loading.value = false; }
}
let landed = false;
// A link to another section while the page is open (not the page's own note of where it is): go there.
let kept = "";
watch(() => q("section"), (id) => { if (id && id !== kept && landed && overview.value) jump(id, false); });
// A section's own filter changed: only that section is counted again.
const ownKey = (id: string) => JSON.stringify(ownParams(id));
const ownSeen = new Map<string, string>();
watch(() => (overview.value?.index ?? []).map(s => `${s.id}=${ownKey(s.id)}`).join("&"), () => {
  for (const s of overview.value?.index ?? []) {
    const now = ownKey(s.id), before = ownSeen.get(s.id);
    ownSeen.set(s.id, now);
    if (before !== undefined && before !== now && loader.block(s.id).status !== "idle") loader.again(s.id);
  }
});

// ---- what the page lists: the report's sections and the parts with their own data, by group
const owner = computed(() => state.me?.role === "owner" && overview.value?.owner !== false);
const clients = computed<Client[]>(() => [
  ...(owner.value ? [{ id: "notify-effect", group: "notify", title: "提醒的效果", client: "notify" as const }] : []),
  ...(owner.value ? [{ id: "pairing", group: "answers", title: "Pair", client: "pairing" as const }] : []),
  ...(owner.value ? [{ id: "output-check", group: "answers", title: "发出前检查", client: "output-check" as const }] : []),
  ...activeModules().flatMap(m => { const slot = m.slots?.insights; return slot ? [{ id: `slot-${m.id}`, group: "code", title: slot.title ?? m.nav?.[0]?.label ?? m.id, client: "slot" as const, component: slot.component }] : []; }),
  ...(owner.value && featureOn("skills") ? [{ id: "personal-skills", group: "code", title: "个人技能", client: "skills" as const }] : []),
  ...(owner.value ? [{ id: "health", group: "system", title: "服务状态", client: "health" as const }] : []),
  ...(workVisible.value ? [{ id: "long", group: "system", title: "每天存下的用量", client: "long" as const }] : []),
]);
/** Parts that turned out to draw nothing for this viewer, and the headings the parts drew. */
const blank = reactive(new Set<string>());
const drawnTitle = reactive(new Map<string, string>());
/** An optional section (研究, 流程) with nothing in it stays a line on the page and leaves the map. */
const quiet = (s: SectionInfo) => !!s.optional && loader.block(s.id).status === "done" && !!loader.block(s.id).section?.empty;
const groups = computed(() => (overview.value?.groups ?? []).map(g => ({
  ...g, items: [...(overview.value?.index ?? []).filter(s => s.group === g.id), ...clients.value.filter(c => c.group === g.id)] as Item[],
})).filter(g => g.items.length));
const navGroups = computed(() => groups.value.map(g => ({ id: g.id, title: g.title,
  items: g.items.filter(i => i.client ? !blank.has(i.id) : !quiet(i)).map(i => ({ id: i.id, title: drawnTitle.get(i.id) ?? i.title })) })).filter(g => g.items.length));
const order = computed(() => groups.value.flatMap(g => g.items.map(i => i.id)));
const reportIds = computed(() => new Set((overview.value?.index ?? []).map(s => s.id)));
/** Parts with their own data that are mounted (they came near the view, or were jumped to). */
const mounted = reactive(new Set<string>());
function want(ids: Iterable<string>) {
  if (tab.value !== "omem" || !pageRoot.value) return;
  const list = [...ids];
  loader.want(list.filter(id => reportIds.value.has(id)));
  for (const id of list) if (!reportIds.value.has(id)) mounted.add(id);
}
function onDrawn(id: string, empty: boolean) {
  if (empty) blank.add(id); else blank.delete(id);
  const title = document.getElementById(`s-${id}`)?.querySelector("h2, h3, strong")?.textContent?.trim();
  if (title && !empty) drawnTitle.set(id, title);
}

// ---- in view: what comes near is fetched; the one at the top is marked and kept in the URL
const active = ref("");
const near = new Set<string>(), band = new Set<string>();
let loadObserver: IntersectionObserver | null = null, spyObserver: IntersectionObserver | null = null;
let holdSpy = 0, urlTimer: ReturnType<typeof setTimeout> | undefined;
function observe() {
  loadObserver?.disconnect(); spyObserver?.disconnect(); near.clear(); band.clear();
  const els = pageRoot.value?.querySelectorAll<HTMLElement>("[data-block]") ?? [];
  if (!els.length) return;
  loadObserver = new IntersectionObserver((entries) => {
    for (const e of entries) { const id = (e.target as HTMLElement).dataset.block!; if (e.isIntersecting) near.add(id); else near.delete(id); }
    want(near);
  }, { rootMargin: "300px 0px 300px 0px" });
  spyObserver = new IntersectionObserver((entries) => {
    for (const e of entries) { const id = (e.target as HTMLElement).dataset.block!; if (e.isIntersecting) band.add(id); else band.delete(id); }
    if (Date.now() < holdSpy) return;
    const top = order.value.find(id => band.has(id));
    if (top && top !== active.value) { active.value = top; keepSection(top); }
  }, { rootMargin: "-12% 0px -70% 0px" });
  els.forEach(el => { loadObserver!.observe(el); spyObserver!.observe(el); });
}
watch(() => order.value.join(","), () => void nextTick(observe));
function keepSection(id: string) {
  clearTimeout(urlTimer);
  urlTimer = setTimeout(() => { if (q("section") !== id && tab.value === "omem") { kept = id; void router.replace({ query: { ...route.query, section: id } }); } }, 300);
}
/** Jump to a part: fetch it now and put it at the top (at once: the parts passed over are not fetched). */
function jump(id: string, keep = true) {
  if (!order.value.includes(id)) return;
  active.value = id; holdSpy = Date.now() + 700; kept = id;
  want([id]);
  pin = { id, until: Date.now() + 3000 };
  void nextTick(() => { align(); if (keep) keepSection(id); });
}
/**
 * The part jumped to stays at the top while the parts around it come in and change height (for a few
 * seconds, until the reader scrolls or types): the browser's own scroll anchoring does not hold it on
 * every width.
 */
let pin: { id: string; until: number } | null = null;
const contentEl = ref<HTMLElement>();
function align() {
  if (!pin || Date.now() > pin.until) { pin = null; return; }
  holdSpy = Date.now() + 400;
  document.getElementById(`s-${pin.id}`)?.scrollIntoView({ block: "start" });
}
const unpin = () => { pin = null; };
const sizes = new ResizeObserver(() => align());
watch(contentEl, (el, old) => { if (old) sizes.unobserve(old); if (el) sizes.observe(el); });
for (const e of ["wheel", "touchstart", "keydown", "pointerdown"]) window.addEventListener(e, unpin, { passive: true });
onBeforeUnmount(() => {
  seq++; loader.reset(); loadObserver?.disconnect(); spyObserver?.disconnect(); sizes.disconnect(); clearTimeout(urlTimer);
  document.removeEventListener("pointerdown", closeExport); document.removeEventListener("keydown", escExport);
  for (const e of ["wheel", "touchstart", "keydown", "pointerdown"]) window.removeEventListener(e, unpin);
});

watch(() => tab.value === "omem" ? [accessKey(), query.value] : null, async (v, previous, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; ++seq; loader.reset(); });
  if (!v || previous?.[0] !== v[0]) {
    overview.value = undefined;
    landed = false;
    exportOpen.value = false;
    mounted.clear();
    blank.clear();
    drawnTitle.clear();
  }
  if (!v) return;
  await loadOverview();
  await nextTick();
  if (!current) return;
  observe();
  if (!landed && overview.value) {
    landed = true;
    const to = q("section") || (q("health") ? "health" : "");
    if (to) jump(to, false); else active.value ||= order.value[0] ?? "";
  }
}, { immediate: true });
// ---- the drawer: opened by any number's link (`detail`), closed back to the number that opened it
let opener: HTMLElement | null = null;
watch(() => q("detail"), (now, before) => {
  if (now && !before) opener = document.activeElement as HTMLElement | null;
  if (!now && before && opener?.isConnected) { const el = opener; void nextTick(() => el.focus()); }
}, { immediate: true });
/**
 * A number's link from the report carries the filters as the server read them (defaults written out);
 * opened from here it keeps the page's own query and adds the number, so nothing is counted again and
 * the number that opened the drawer stays where it is.
 */
const baseQuery = computed(() => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(route.query)) if (k !== "detail" && k !== "pick") for (const x of [v].flat()) if (typeof x === "string") p.append(k, x);
  if (!p.has("tab")) p.set("tab", "omem");
  return p.toString();
});
function here(link?: string) {
  const key = link?.startsWith("#/insights?") ? new URLSearchParams(link.slice("#/insights?".length)).get("detail") : null;
  return key ? `#/insights?${baseQuery.value}&detail=${encodeURIComponent(key)}` : link;
}
/** The drawer counts the number's section as the page shows it: the page's filters and that section's own. */
const drawerFilters = computed(() => {
  const id = q("detail").split(":")[0], p = new URLSearchParams(query.value);
  for (const [k, v] of Object.entries(ownParams(id))) p.set(`${id}.${k}`, v);
  return p.toString();
});
function closeDetail() {
  const next = { ...route.query }; delete next.detail; delete next.pick;
  void router.replace({ path: "/insights", query: next });
}

// ---- how the sections read
const spaceName = (id: string) => state.spaces.find(s => s.id === id)?.name ?? id;
const keyFigures = computed(() => (overview.value?.keys ?? []).map(m => figure(m, here)));
const layout = computed<LayoutOptions>(() => ({
  scenes: overview.value?.scenes ?? [], keyKeys: new Set((overview.value?.keys ?? []).map(m => m.key)), here,
  rowName: (table, row) => table === "空间" || table === "按空间" ? spaceName(row) : table === "按运行种类" ? runKindLabel[row] ?? row : row,
}));
/** The search funnel follows the period and the space only: with other filters it is not drawn. */
const funnelShown = computed(() => !["by", "bot", "scene", "profile", "backend", "model", "origin", "chat"].some(k => q(k)));

// ---- the owner's own assumption, kept in this browser only
const estimate = ref("");
try { estimate.value = localStorage.getItem("omem.insights.minutes") ?? ""; } catch { /* storage may be turned off */ }
watch(estimate, v => { try { if (v) localStorage.setItem("omem.insights.minutes", v); else localStorage.removeItem("omem.insights.minutes"); } catch { /* storage may be turned off */ } });
const assumedMinutes = computed(() => Number(estimate.value) > 0 && Number.isFinite(Number(estimate.value)) ? Number(estimate.value) : null);
const answered = computed(() => loader.block("shield").section?.metrics.find(m => m.key === "shield:answered")?.value);
</script>

<template>
  <div v-if="tab" ref="pageRoot" class="page data">
    <div class="page-head">
      <div class="grow">
        <h1>{{ bilingual("数据", "Data") }}</h1>
        <p v-if="tab === 'usage'">{{ bilingual("查看运行次数和已上报的 Token 用量。", "Run counts and reported token usage.") }}</p>
        <p v-else-if="tab === 'work'">你工作上的数：助手按观测计划定义，按时去各系统取。</p>
        <p v-else>omem 和机器人这段时间做了什么、用了多少 token。点任何一个数，看它是怎么来的。</p>
      </div>
    </div>

    <div class="bar">
      <UiSegmented :model-value="tab" :options="tabs" :aria-label="bilingual('看哪类数据', 'Data view')" @update:model-value="setTab" />
      <span class="grow" />
      <MetricFiles v-if="tab === 'work'" :key="accessKey()" />
      <template v-else-if="tab === 'omem'">
        <UiSegmented :model-value="period" :options="periods" size="sm" aria-label="看哪一段时间" @update:model-value="choosePeriod" />
        <UiCheckbox :model-value="q('compare') === 'true'" switch @update:model-value="setFilter('compare', $event)">和上一段比</UiCheckbox>
        <button type="button" class="btn ghost sm" :aria-expanded="showFilters" @click="showFilters = !showFilters">筛选{{ activeFilters ? `（${activeFilters}）` : "" }}</button>
        <div ref="exportBox" class="export">
          <button type="button" class="btn ghost sm" aria-haspopup="menu" :aria-expanded="exportOpen" @click="exportOpen = !exportOpen">导出<Icon name="down" :size="13" /></button>
          <div v-if="exportOpen" class="export-menu" role="menu" @keydown.esc="exportOpen = false">
            <a role="menuitem" :href="exportUrl('md')" @click="exportOpen = false">Markdown<span class="muted small">报告</span></a>
            <a role="menuitem" :href="exportUrl('csv')" @click="exportOpen = false">CSV<span class="muted small">表格</span></a>
          </div>
        </div>
      </template>
    </div>

    <UsageSummary v-if="tab === 'usage'" :key="accessKey()" />
    <MetricsBoard v-else-if="tab === 'work'" scope="work" :focus="q('metric') || undefined" />
    <template v-else-if="tab === 'omem'">
      <div v-if="period === 'custom'" class="toolbar">
        <label class="field"><span>从</span><UiDateTime :model-value="dateValue(q('from') || overview?.from || '')" :clearable="false" aria-label="开始日期" @update:model-value="selectDate('from', $event)" /></label>
        <label class="field"><span>到</span><UiDateTime :model-value="dateValue(q('to') || overview?.to || '')" :clearable="false" aria-label="结束日期" @update:model-value="selectDate('to', $event)" /></label>
        <span class="muted small">最多 180 天</span>
      </div>
      <InsightsFilters v-if="showFilters && overview" :options="overview.options" :scenes="overview.scenes" :values="filterValues" :active="activeFilters" @set="setFilters" @clear="clearFilters" />

      <p v-if="error" class="err" role="alert">{{ error }} <button type="button" class="btn sm" @click="loadOverview">重试</button></p>
      <template v-if="loading && !overview">
        <Skeleton :rows="2" />
        <div class="layout"><span /><div class="content"><Skeleton v-for="n in 3" :key="n" :rows="4" /></div></div>
      </template>

      <template v-else-if="overview">
        <section class="keys" aria-label="关键的数" :aria-busy="loading">
          <p class="range muted small">{{ overview.from }} 至 {{ overview.to }}<template v-if="overview.owner === false"> · 只有你自己触发的、和你有权看的部分</template></p>
          <MetricRow v-if="keyFigures.length" :items="keyFigures" />
        </section>

        <div class="layout">
          <InsightsNav :groups="navGroups" :active="active" @jump="jump" />
          <div ref="contentEl" class="content">
            <section v-for="g in groups" :key="g.id" class="group" :aria-labelledby="`g-${g.id}`">
              <h2 :id="`g-${g.id}`" class="eyebrow">{{ g.title }}</h2>
              <template v-for="item in g.items" :key="item.id">
                <ReportSection v-if="!item.client" :info="item" :block="loader.block(item.id)" :layout="layout" :values="ownParams(item.id)"
                  :funnel="item.id === 'knowledge' && funnelShown" @param="(k, v) => setOwn(item, k, v)" @retry="loader.again(item.id)">
                  <SearchFunnel v-if="item.id === 'knowledge' && funnelShown" :from="overview.from" :to="overview.to" :space="q('space') || undefined" :owner="owner" :kind="ownParams('knowledge').kind" />
                  <CarriedKnowledge v-if="item.id === 'knowledge' && loader.block(item.id).section?.carried" :rows="loader.block(item.id).section!.carried!" />
                  <EntryVerdicts v-if="item.id === 'yield' && loader.block(item.id).section" :section="loader.block(item.id).section!" />
                  <PageSources v-if="item.id === 'distill' && loader.block(item.id).section?.pageSources !== undefined && !loader.block(item.id).section!.empty" :section="loader.block(item.id).section!" :owner="owner" />
                </ReportSection>
                <LazyBlock v-else :id="item.id" :show="mounted.has(item.id)" @empty="onDrawn(item.id, $event)">
                  <NotifyEffect v-if="item.client === 'notify'" />
                  <PairingInsights v-else-if="item.client === 'pairing'" :from="overview.from" :to="overview.to" />
                  <OutputCheckInsights v-else-if="item.client === 'output-check'" :from="overview.from" />
                  <component :is="item.component" v-else-if="item.client === 'slot'" :from="overview.from" :to="overview.to" :space="q('space') || undefined" />
                  <PersonalSkillsInsights v-else-if="item.client === 'skills'" />
                  <ServiceHealth v-else-if="item.client === 'health'" />
                  <div v-else class="long">
                    <div class="long-head">
                      <h3>每天存下的用量</h3>
                      <HelpText>omem 每天存一份自己的用量（运行、回答、token 等），原始记录过期以后这些走势还在。点一个数，看它按天的走势和拆开的各部分。</HelpText>
                    </div>
                    <MetricsBoard scope="omem" :focus="q('metric') || undefined" />
                  </div>
                </LazyBlock>
              </template>
            </section>

            <footer class="foot">
              <details class="how">
                <summary>场景是怎么分的</summary>
                <p>按任务的类型分，不看任务里调用了什么工具。定时的巡检和唤醒，没有新动静、安静结束的，算在系统自己的整理里。</p>
                <dl>
                  <template v-for="scene in overview.scenes" :key="scene">
                    <dt>{{ scene }}</dt>
                    <dd>{{ Object.entries(overview.sceneTable).filter(([, value]) => value === scene).map(([kind]) => kind).join("、") || "按 Agent 的角色认出来的" }}</dd>
                  </template>
                </dl>
              </details>
              <details v-if="overview.owner" class="how">
                <summary>按你自己的假设换算</summary>
                <p>页面不替你估“省了多少时间”。你可以自己填一个假设，它只存在这个浏览器里。</p>
                <label class="field estimate"><span>替你答一次，按省多少分钟算</span><input v-model="estimate" class="input" inputmode="decimal" placeholder="不填就不换算" aria-label="替你答一次按省多少分钟算" /></label>
                <p v-if="assumedMinutes && answered != null">估算：{{ Math.round(answered * assumedMinutes * 10) / 10 }} 分钟（替你答了 {{ answered }} 次 × 每次 {{ assumedMinutes }} 分钟）。这是按你填的假设算的，不是量出来的。</p>
                <p v-else-if="assumedMinutes" class="muted">“替你挡了多少”那一块算出来以后，这里才有估算。</p>
              </details>
              <p class="muted small">统计于 {{ fmt(overview.generatedAt, { hour12: false }) }}，日期按 {{ overview.timezone }} 算。别人问机器人的内容只计数，不显示。</p>
            </footer>
          </div>
        </div>
      </template>

      <InsightDrawer v-if="q('detail')" :key="accessKey()" :metric="q('detail')" :filters="drawerFilters" @close="closeDetail" />
    </template>
  </div>
</template>

<style scoped>
/* The page is on --bg, not on a panel: the ring around a chart's dots takes its colour. */
.data { min-width: 0; --chart-surface: var(--bg); }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin: -4px 0 24px; min-width: 0; }
.grow { flex: 1; }
.export { position: relative; }
.export > .btn { gap: 4px; }
.export-menu { position: absolute; top: calc(100% + 4px); right: 0; z-index: 20; min-width: 168px; display: grid; padding: 4px; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12); }
.export-menu a { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 6px 10px; border-radius: 6px; color: inherit; text-decoration: none; font-size: 13px; }
.export-menu a:hover, .export-menu a:focus-visible { background: var(--hover); }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin-bottom: 16px; }
.err { color: var(--danger); font-size: 13px; }

.keys { display: grid; gap: 12px; margin-bottom: 24px; }
.keys .range { margin: 0; }
/* Wide: the map in a column at the left, the sections beside it. */
.layout { display: grid; grid-template-columns: 168px minmax(0, 1fr); gap: 40px; align-items: start; min-width: 0; }
.content { display: flex; flex-direction: column; min-width: 0; }
.group { display: flex; flex-direction: column; gap: 24px; padding: 8px 0 32px; min-width: 0; }
.group + .group { padding-top: 32px; border-top: 1px solid var(--line); }
.group > h2.eyebrow { margin: 0 0 -8px; font-size: 12px; font-weight: 500; letter-spacing: .14em; color: var(--muted); }
.group > :deep(.sec + .sec), .group > :deep(.sec + .lazy), .group > :deep(.lazy + .sec), .group > :deep(.lazy + .lazy) { padding-top: 24px; border-top: 1px dashed var(--line); }
.long { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.long-head { display: grid; gap: 4px; max-width: 56em; min-width: 0; }
.long-head h3 { margin: 0; font-size: 15px; font-weight: 650; }

.how { font-size: 12px; color: var(--muted); }
.how summary { cursor: pointer; width: fit-content; }
.how p { margin: 8px 0; max-width: 56em; line-height: 1.6; }
.how dl { margin: 8px 0 0; }
.how dt { color: var(--ink-2); }
.how dd { margin: 0 0 8px; overflow-wrap: anywhere; }
.estimate { max-width: 280px; margin: 8px 0; }
.foot { display: grid; gap: 8px; margin-top: 8px; padding-top: 16px; border-top: 1px solid var(--line); }
.foot > p { margin: 0; }

/* Narrow: the map is a row of chips kept at the top. */
@media (max-width: 860px) {
  .layout { display: block; }
  .group { padding-top: 24px; }
}
@media (max-width: 760px) {
  .bar { margin-bottom: 16px; }
}
</style>

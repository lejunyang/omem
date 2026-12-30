<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent, onServerResync } from "../../../api";
import { capIn } from "../../../lib/caps";
import { pageParam } from "../../../lib/route";
import { state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import Effects from "../components/effects/Effects.vue";
import PushPosts from "../components/push/PushPosts.vue";
import TrackingBoard from "../components/TrackingBoard.vue";
import TrackingSettings from "../components/TrackingSettings.vue";
import TrackingTable from "../components/TrackingTable.vue";
import { approvalStates, filterRows, ownerOptions, stageOptions, tierOptions, type Filter, type Overview } from "../lib/overview";
import { signalOptions } from "../lib/signals";

/**
 * 一个团队空间的团队跟踪（docs/v2/loops/team-tracking.md 第 10 节）：外部系统里的单子现在到哪，按团队分的列看；
 * 有“管理团队跟踪”的人多三个页签：要发到群里等着确认的，流程、推送、提醒和定级有没有用，和设置。提醒是插件和团队的标准给的，都没给时只摆事实，不写正常不正常。
 */
const route = useRoute(), router = useRouter();
const space = pageParam("tracking", "space").value;
if (space !== state.space && state.spaces.some(s => s.id === space)) state.space = space;
watch(() => state.space, s => { if (s !== space) void router.push(`/tracking/${encodeURIComponent(s)}`); });
const here = computed(() => state.spaces.find(s => s.id === space));
const personal = computed(() => here.value?.kind === "personal");
const manage = computed(() => !personal.value && capIn("tracking.manage", space));
type Tab = "overview" | "posts" | "effects" | "settings";
const TABS: { value: Tab; label: string }[] = [{ value: "overview", label: "总览" }, { value: "posts", label: "待确认的推送" }, { value: "effects", label: "效果" }, { value: "settings", label: "设置" }];
const tab = computed<Tab>({
  get: () => (manage.value && TABS.find(t => t.value === route.query.tab)?.value || "overview"),
  set: v => void router.replace({ query: v === "overview" ? {} : { tab: v } }),
});

const data = ref<Overview | null>(null), error = ref(""), now = ref(Date.now());
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  const n = ++seq;
  try {
    const d = await get<Overview>(`/api/tracking/${encodeURIComponent(space)}/overview`);
    if (n === seq) { data.value = d; error.value = ""; now.value = Date.now(); }
  } catch (e) { if (n === seq) { data.value = null; error.value = (e as Error).message; } }
}
function soon() { clearTimeout(timer); timer = setTimeout(() => void load(), 600); }
onMounted(load);
// 改完设置回到总览，马上按新的样子显示。
watch(tab, v => { if (v === "overview") void load(); });
const off = onServerEvent(e => { if (e.type === "changed" && (e.entity === "item" || e.entity === "space")) soon(); });
const resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; clearTimeout(timer); off(); resync(); });

const VIEW_KEY = "omem.trackingView";
type View = "board" | "table";
const view = ref<View>((() => { try { return localStorage.getItem(VIEW_KEY) === "table" ? "table" : "board"; } catch { return "board"; } })());
watch(view, v => { try { localStorage.setItem(VIEW_KEY, v); } catch { /* private mode */ } });

const none = (): Filter & { stage: string; approval: string } => ({ column: "", stage: "", approval: "", owner: "any", tier: "", signal: "", unreadable: false, q: "" });
const filter = ref(none());
const rows = computed(() => data.value?.rows ?? []);
const shown = computed(() => filterRows(rows.value, filter.value));
const approvals = [{ value: "", label: "全部验收状态" }, ...Object.entries(approvalStates).map(([value, label]) => ({ value, label })), { value: "unknown", label: "无可见验收记录" }];
const stages = computed(() => stageOptions(rows.value));
const lost = computed(() => rows.value.filter(r => r.unreadable).length);
/** 筛了一列时看板只画那一列。 */
const columns = computed(() => (data.value?.columns ?? []).filter(c => !filter.value.column || c.key === filter.value.column));
</script>

<template>
  <div class="page tracking">
    <header class="page-head">
      <div>
        <h1>团队跟踪</h1>
        <p>{{ here?.name ?? space }}<template v-if="rows.length"> · {{ rows.length }} 件需求</template></p>
      </div>
      <span class="spacer" />
      <UiSegmented v-if="manage" v-model="tab" size="sm" aria-label="看哪一页" :options="TABS" />
    </header>

    <TrackingSettings v-if="tab === 'settings'" :space="space" />
    <PushPosts v-else-if="tab === 'posts'" :space="space" @settings="tab = 'settings'" />
    <Effects v-else-if="tab === 'effects'" :space="space" />
    <template v-else>
      <p v-if="error" class="err" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
      <Skeleton v-if="!data && !error" variant="cards" :rows="4" />
      <div v-else-if="data && !rows.length" class="empty">
        <template v-if="personal">
          <h3>个人空间没有团队跟踪</h3>
          <p>左上角换一个团队空间看。</p>
        </template>
        <template v-else-if="!data.hasSources">
          <h3>还没有可看的需求</h3>
          <p>已受理、你能打开的本地需求会列在这里。团队还可以订阅外部单据。</p>
          <button v-if="manage" type="button" class="btn primary sm" @click="tab = 'settings'">去设置</button>
        </template>
        <template v-else>
          <h3>来源设好了，还没读到单子</h3>
          <p>{{ manage ? "单子定时同步进来。等不及可以在设置里点“立刻同步”，那里也写着现在有没有问题。" : "单子定时同步进来，过一会儿再看。" }}</p>
          <button v-if="manage" type="button" class="btn sm" @click="tab = 'settings'">看同步情况</button>
        </template>
      </div>
      <template v-else-if="data">
        <div class="filters">
          <label class="search"><Icon name="search" :size="14" /><input v-model="filter.q" type="search" placeholder="搜标题或单号" aria-label="搜标题或单号" /></label>
          <UiSelect v-model="filter.column" size="sm" width="140px" aria-label="哪一列" :options="[{ value: '', label: '全部列' }, ...data.columns.map(c => ({ value: c.key, label: c.name }))]" />
          <UiSelect v-if="rows.some(r => r.request) && stages.length || filter.stage" v-model="filter.stage" size="sm" width="140px" aria-label="当前阶段" :options="[{ value: '', label: '全部阶段' }, ...stages]" />
          <UiSelect v-if="rows.some(r => r.request?.reviews?.length) || filter.approval" v-model="filter.approval" size="sm" width="156px" aria-label="验收状态" :options="approvals" />
          <UiSelect v-model="filter.owner" size="sm" width="160px" aria-label="谁负责" :options="[{ value: 'any', label: '全部负责人' }, ...ownerOptions(rows)]" />
          <UiSelect v-model="filter.tier" size="sm" width="140px" aria-label="哪一级" :options="tierOptions(rows, data.tiers)" />
          <UiSelect v-if="rows.some(r => r.signals.length) || filter.signal" v-model="filter.signal" size="sm" width="130px" aria-label="哪种提醒" :options="signalOptions(rows)" />
          <UiCheckbox v-if="lost || filter.unreadable" v-model="filter.unreadable" size="sm">只看读不到的（{{ lost }}）</UiCheckbox>
          <span class="spacer" />
          <UiSegmented v-model="view" size="sm" aria-label="怎么看" :options="[{ value: 'board', label: '看板' }, { value: 'table', label: '表格' }]" />
        </div>
        <p v-if="!shown.length" class="empty">没有符合这些条件的需求。<button type="button" class="btn ghost sm" @click="filter = none()">清空筛选</button></p>
        <TrackingTable v-else-if="view === 'table'" :rows="shown" :space="space" :now="now" />
        <TrackingBoard v-else :space="space" :all="data.columns" :columns="columns" :rows="shown" :now="now" />
      </template>
    </template>
  </div>
</template>

<style scoped>
.tracking { max-width: 1400px; }
.err { color: var(--danger); }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; margin-bottom: 14px; font-size: 13px; }
.search { display: flex; align-items: center; gap: 6px; flex: 0 1 240px; min-width: 0; height: 30px; padding: 0 10px; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--panel); color: var(--muted); }
.search input { flex: 1; min-width: 0; border: 0; background: none; outline: none; color: var(--ink); font: inherit; }
.search:focus-within { border-color: var(--accent); }
@media (max-width: 760px) {
  .search { flex: 1 1 100%; }
  .filters > :deep(.ui-select) { flex: 1 1 130px; }
}
</style>

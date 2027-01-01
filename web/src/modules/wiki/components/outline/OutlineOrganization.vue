<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ApiError, get, onServerEvent, post } from "../../../../api";
import { capIn } from "../../../../lib/caps";
import { plainLine } from "../../../../lib/plain";
import { openCitation } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import type { Outline } from "../../lib/outline";

const labels = { misplaced: "位置不符", unfiled: "未归栏", flat: "栏目平铺", duplicate: "同名候选" };
type Flag = keyof typeof labels;
type Row = { slug: string; title: string; section?: string; folder?: string; flags: Flag[] };
type Preview = Record<Flag, number> & {
  base: string; total: number; guides?: number; matches: number; rows: Row[]; next?: number; running?: string;
};
const props = defineProps<{ space: string; outline: Outline; direct?: boolean }>();
const emit = defineEmits<{ started: [] }>();
const hasOutline = computed(() => !!props.outline.sections.length);
const expanded = ref(!!props.direct);
const filter = ref<"all" | Flag>("all");
const query = ref(""), focus = ref("");
const result = ref<Preview>();
const offsets = ref([0]);
const offset = computed(() => offsets.value.at(-1)!);
const options = computed(() => [
  { value: "all" as const, label: "全部" },
  ...(Object.keys(labels) as Flag[]).map(value => ({ value, label: labels[value] + (result.value ? " " + result.value[value] : "") })),
]);
const loading = ref(false), starting = ref(false);
const allMatches = ref<number>();
const error = ref(""), notice = ref("");
const root = computed(() => `/api/wiki/${encodeURIComponent(props.space)}`);
let request = 0, disposed = false;
let timer: ReturnType<typeof setTimeout> | undefined;
function poll() {
  clearTimeout(timer);
  if (result.value?.running) timer = setTimeout(() => void load(), 10000);
}

async function load(delay = 0) {
  clearTimeout(timer);
  const mine = ++request;
  if (starting.value) return;
  loading.value = true;
  error.value = "";
  if (delay) {
    timer = setTimeout(() => void load(), delay);
    return;
  }
  const params = new URLSearchParams({ filter: filter.value, offset: String(offset.value) });
  if (query.value.trim()) params.set("q", query.value.trim());
  try {
    const data = await get<Preview>(`${root.value}/organization?${params}`);
    if (mine !== request) return;
    if (offset.value && !data.rows.length) return first();
    if (result.value?.running && !data.running) notice.value = "整理已结束，以下是最新检查结果。";
    if (result.value?.base !== data.base) allMatches.value = undefined;
    if (filter.value === "all" && !query.value.trim()) allMatches.value = data.matches;
    result.value = data;
    poll();
  } catch (e) {
    if (mine === request) error.value = (e as Error).message;
  } finally {
    if (mine === request) loading.value = false;
  }
}
function first(delay = 0) {
  offsets.value = [0];
  void load(delay);
}
watch(query, () => first(220));
watch(filter, () => first());
watch(() => props.outline, () => first(), { immediate: true });
watch(() => props.direct, direct => { expanded.value = !!direct; });

async function start() {
  const snapshot = result.value;
  if (!snapshot?.base || (!snapshot.total && !snapshot.guides) || snapshot.running || starting.value || loading.value || error.value) return;
  starting.value = true;
  notice.value = "";
  try {
    const run = await post<{ id: string }>(`${root.value}/organize`, { base: snapshot.base, focus: focus.value.trim() || undefined });
    if (disposed) return;
    snapshot.running = run.id;
    focus.value = "";
    emit("started");
    poll();
  } catch (e) {
    if (disposed) return;
    if (e instanceof ApiError && e.status === 409) {
      notice.value = e.message + " 请核对最新检查结果。";
      starting.value = false;
      first();
    } else error.value = (e as Error).message;
  } finally {
    if (!disposed) starting.value = false;
  }
}
const off = onServerEvent(e => {
  if (e.type === "run" && e.runId === result.value?.running && !["queued", "running"].includes(e.status)) first();
});
onBeforeUnmount(() => { disposed = true; ++request; clearTimeout(timer); off(); });
</script>

<template>
  <details v-if="direct || !result || result.total || result.guides || error" class="organization" :open="expanded" @toggle="expanded = ($event.target as HTMLDetailsElement).open">
    <summary>
      {{ hasOutline ? "按提纲整理已有页面" : "整理已有页面" }}
      <span class="small muted" v-if="error">请重试</span>
      <span class="small muted" v-else-if="result?.running">整理中</span>
      <span class="small muted" v-else-if="loading">检查中…</span>
      <span class="small muted" v-else-if="result">已检查 {{ result.total }} 页<template v-if="allMatches !== undefined">，{{ allMatches }} 页有提示</template></span>
    </summary>
    <div v-if="expanded" class="check">
      <p v-if="notice" role="status" class="small warn-text">{{ notice }}</p>
      <p v-if="error" role="alert" class="small error">{{ error }} <button class="btn sm" type="button" @click="first()">重新检查</button></p>
      <template v-else-if="result && !result.total && !result.guides && !loading">
        <p class="small muted">这个空间暂无可整理的共享知识页或案例。</p>
      </template>
      <template v-else>
        <div v-if="result" class="filters" :inert="starting">
          <UiSegmented v-model="filter" :options="options" aria-label="按目录问题筛选" size="sm" />
          <input v-model="query" class="input sm" type="search" aria-label="筛选整理页面" placeholder="标题或路径" maxlength="200" />
        </div>
        <p class="small muted">筛选只影响预览。一页可有多种提示，整理时会核对全部共享正文和案例<template v-if="hasOutline && result?.guides">，还会检查 {{ result.guides }} 篇目录导读</template>。</p>
        <Skeleton v-if="loading" variant="lines" :rows="3" />
        <template v-else-if="result">
          <VirtualList v-if="result.rows.length" :key="offset" class="rows" :items="result.rows" :item-key="r => r.slug" :estimate="58">
            <template #default="{ item: row }">
              <div class="record">
                <button type="button" class="link" @click="openCitation({ kind: 'page', space, slug: row.slug }, true)">{{ plainLine(row.title) || row.slug }}</button>
                <span class="small muted">{{ row.flags.map(flag => labels[flag]).join(" · ") }}</span>
                <div class="small muted path">{{ row.slug }}<template v-if="row.section"> · {{ row.section }}</template><template v-if="row.folder"> · 提纲目录 {{ row.folder }}/</template></div>
              </div>
            </template>
          </VirtualList>
          <p v-else class="small muted">{{ query.trim() || filter !== "all" ? "没有符合条件的页面。" : "暂未发现需要调整的页面。" }}</p>
          <div v-if="result.matches" class="row wrap small muted">
            <span>第 {{ offset + 1 }}–{{ offset + result.rows.length }} 页，共 {{ result.matches }} 页</span>
            <span class="spacer" />
            <button v-if="offset" type="button" class="btn sm" :disabled="starting" @click="offsets.pop(); load()">上一批</button>
            <button v-if="result.next !== undefined" type="button" class="btn sm" :disabled="starting" @click="offsets.push(result.next); load()">下一批</button>
          </div>
        </template>
        <div v-if="result?.running" class="row small" role="status">
          <span>正在整理目录</span>
          <router-link v-if="capIn('runs.view', space, { own: true })" :to="`/runs/${encodeURIComponent(result.running)}`">查看运行</router-link>
          <button type="button" class="btn ghost sm" @click="first()">刷新进度</button>
        </div>
        <template v-else-if="result">
          <textarea v-model="focus" class="textarea" aria-label="整理要求" rows="2" maxlength="1000" :disabled="starting" placeholder="整理要求（选填），例如把退款案例按原因分目录，保留每季度的复盘。" />
          <div class="action">
            <p class="small muted">{{ hasOutline ? "助理会按提纲整理并移动页面，保留旧链接。正文合并会先出整合稿，采纳后才生效。" : "还没有提纲，助理会将散落或拥挤的页面归入目录，保留旧链接。" }}</p>
            <button type="button" class="btn primary sm" :disabled="starting || loading" @click="start">{{ starting ? "正在提交…" : "开始整理" }}</button>
          </div>
        </template>
      </template>
    </div>
  </details>
</template>

<style scoped>
.organization { min-width: 0; font-size: 14px; container-type: inline-size; }
summary { cursor: pointer; font-weight: 600; }
summary span { margin-left: 6px; font-weight: 400; }
.check { display: grid; grid-template-columns: minmax(0,1fr); gap: 10px; margin-top: 12px; }
.filters, .action, .record { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; min-width: 0; }
.filters .input { flex: 1 1 150px; min-width: 0; }
.filters :deep(.ui-seg) { flex-wrap: wrap; }
p { margin: 0; line-height: 1.6; }
.error { color: var(--danger); }
.rows { overflow-y: auto; max-height: min(34vh, 270px); }
.record { padding: 8px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.link { flex: 1 1 200px; min-width: 0; padding: 0; text-align: left; font: inherit; color: var(--accent); background: none; border: none; cursor: pointer; }
.link:hover { text-decoration: underline; }
.path { flex-basis: 100%; }
.action p { flex: 1 1 240px; }
@container (max-width: 520px) {
  .filters :deep(.ui-seg) { display: grid; grid-template-columns: auto repeat(2, minmax(0, 1fr)); width: 100%; }
  .filters :deep(.ui-seg button:first-child) { grid-row: 1 / span 2; height: 100%; }
  .filters :deep(.ui-seg button) { white-space: normal; overflow-wrap: anywhere; height: auto; min-height: 26px; }
}
</style>

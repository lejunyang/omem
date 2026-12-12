<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ApiError, get } from "../../../api";
import { fmt } from "../../../lib/time";
import { AREA_NAME, SEVERITY_NAME, type Incident } from "../../plugins/lib/telemetry";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 最近的错误 (GET /api/incidents, src/kernel/base/diagnostics/incidents.ts): one record per problem, repeats folded into a count
 * within ten minutes, kept 30 days. Newest first; filter by area. Hidden for whoever may not read them.
 */
const emit = defineEmits<{ hidden: [] }>();

const SHOWN = 8;
const list = ref<Incident[] | null>(null);
const error = ref("");
const area = ref("");
const all = ref(false);
let seq = 0;

async function load() {
  const mine = ++seq;
  list.value = null;
  error.value = "";
  try {
    const rows = await get<Incident[]>(`/api/incidents${area.value ? `?area=${area.value}` : ""}`);
    if (mine === seq) list.value = rows;
  } catch (e) {
    if (mine !== seq) return;
    if (e instanceof ApiError && e.status === 403) emit("hidden");
    else error.value = (e as Error).message;
  }
}
onMounted(load);

const areaOptions = [{ value: "", label: "全部" }, ...Object.entries(AREA_NAME).map(([value, label]) => ({ value, label }))];
const shown = computed(() => (all.value ? list.value : list.value?.slice(0, SHOWN)) ?? []);
const when = (iso: string) => fmt(iso, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
function setArea(v: string) {
  area.value = v;
  all.value = false;
  void load();
}
</script>

<template>
  <div class="incidents">
    <div class="inc-head">
      <h3 class="inc-title">最近的错误</h3>
      <span class="muted small">同一个问题十分钟内合成一条，留 30 天</span>
      <span class="spacer" />
      <UiSelect :model-value="area" size="sm" width="140px" :options="areaOptions" aria-label="按错误的来源筛选" @change="(v) => setArea(v as string)" />
    </div>
    <p v-if="error" role="alert" class="muted small">错误记录没拿到：{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!list" variant="text" :rows="3" />
    <p v-else-if="!list.length" class="muted small">{{ area ? `“${AREA_NAME[area]}”这一类最近 30 天没有记录错误。` : "最近 30 天没有记录错误。" }}</p>
    <template v-else>
      <ul class="inc-list">
        <li v-for="i in shown" :key="i.id" :class="i.severity">
          <span class="inc-sev"><span class="dot" aria-hidden="true" />{{ SEVERITY_NAME[i.severity] ?? i.severity }}</span>
          <div class="inc-main">
            <div class="inc-meta">
              <span>{{ AREA_NAME[i.area] ?? i.area }}</span>
              <code>{{ i.code }}</code>
              <span v-if="i.count > 1" class="badge">{{ i.count }} 次</span>
              <RouterLink v-if="i.runId" class="lnk" :to="`/runs/${i.runId}`">看运行</RouterLink>
            </div>
            <p class="inc-msg" :title="i.message">{{ i.message }}</p>
          </div>
          <span class="inc-time" :title="i.count > 1 ? `第一次 ${when(i.firstAt)}` : undefined">{{ when(i.lastAt) }}</span>
        </li>
      </ul>
      <button v-if="list.length > SHOWN" class="lnk small inc-all" @click="all = !all">{{ all ? `只看最近 ${SHOWN} 条` : `看全部 ${list.length} 条` }}</button>
    </template>
  </div>
</template>

<style scoped>
.incidents {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.inc-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
}
.inc-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}
.inc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  font-size: 13px;
}
.inc-list li {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr) auto;
  gap: 4px 12px;
  align-items: start;
  padding: 8px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.inc-sev {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  color: var(--ink-2);
}
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--line-strong);
}
.warn .dot { background: var(--warn); }
.error .dot,
.fatal .dot { background: var(--danger); }
.fatal .inc-sev { color: var(--danger); font-weight: 600; }
.inc-main {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.inc-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  min-width: 0;
}
.inc-meta code {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ink-2);
  overflow-wrap: anywhere;
  word-break: break-all;
}
.inc-msg {
  margin: 0;
  color: var(--ink-2);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.inc-time {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.inc-all {
  justify-self: start;
}
@media (max-width: 560px) {
  .inc-list li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .inc-sev {
    grid-column: 1;
  }
  .inc-main {
    grid-column: 1 / -1;
    grid-row: 2;
  }
}
</style>

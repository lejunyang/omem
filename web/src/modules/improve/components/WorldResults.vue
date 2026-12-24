<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get } from "../../../api";
import { relTime } from "../../../store";
import { mainLine, type ResultItem } from "../lib/worlds";
import WorldResultView from "./WorldResultView.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * What was measured on frozen libraries (docs/v2/loops/worlds.md 第 9 节), the newest first; one opens in place
 * (`?result=<id>`). They are made by scripts, so this is a place to look, not to start one.
 */
const route = useRoute(), router = useRouter();
const kinds = ref<Record<string, string>>({});
const results = ref<ResultItem[] | null>(null);
const failed = ref("");
const kind = ref("");
let timer: ReturnType<typeof setTimeout> | undefined, gone = false;

async function load() {
  try {
    const r = await get<{ kinds: Record<string, string>; results: ResultItem[] }>("/api/evals/results");
    if (gone) return;
    kinds.value = r.kinds;
    results.value = r.results;
    failed.value = "";
    clearTimeout(timer);
    if (r.results.some(going)) timer = setTimeout(load, 15_000);
  } catch (e) { if (!gone) failed.value = (e as Error).message; }
}
onMounted(load);
onBeforeUnmount(() => { gone = true; clearTimeout(timer); });

const open = computed(() => (typeof route.query.result === "string" ? route.query.result : null));
const show = (id: string | null) => router.push({ query: { ...route.query, result: id ?? undefined } });
const going = (r: ResultItem) => !r.finishedAt && Date.now() - Date.parse(r.startedAt) < 2 * 86_400_000;
const there = computed(() => Object.entries(kinds.value).filter(([k]) => results.value?.some((r) => r.kind === k)));
const shown = computed(() => (results.value ?? []).filter((r) => !kind.value || r.kind === kind.value));
function dropped() {
  results.value = (results.value ?? []).filter((r) => r.id !== open.value);
  void show(null);
}
</script>

<template>
  <WorldResultView v-if="open" :id="open" @back="show(null)" @dropped="dropped" />
  <div v-else class="wr">
    <Skeleton v-if="!results && !failed" :rows="4" />
    <p v-else-if="failed" class="muted small">{{ failed }}</p>
    <div v-else-if="!results?.length" class="empty-note">
      <p>还没有在冻结库上跑过评测。</p>
      <p class="muted small">先冻结一份：<code>omem eval world freeze --space &lt;空间&gt;</code>。再按文档里“冻结与回放”一篇跑，结果会出现在这里。</p>
    </div>
    <template v-else>
      <UiSelect v-if="there.length > 1" v-model="kind" size="sm" width="160px" aria-label="量的是什么" :options="[{ value: '', label: '全部种类' }, ...there.map(([value, label]) => ({ value, label }))]" />
      <button v-for="r in shown" :key="r.id" type="button" class="case" @click="show(r.id)">
        <span class="q">{{ r.title }}<template v-if="r.title !== kinds[r.kind]"> · {{ kinds[r.kind] }}</template></span>
        <span class="meta muted small">
          <span class="badge" :class="{ ok: r.finishedAt && !r.error, danger: r.error, warn: going(r) }">{{ r.error ? "没跑成" : r.finishedAt ? "跑完" : going(r) ? "在跑" : "中断了" }}</span>
          <span>{{ relTime(r.startedAt) }}</span>
          <span>{{ r.setups.join(" / ") }}</span>
          <span v-if="r.replays">回放 {{ r.replays }} 次</span>
          <span v-if="r.notes" class="badge warn">有 {{ r.notes }} 处要留意</span>
        </span>
        <span class="muted small line">{{ r.error ?? mainLine(r) }}</span>
      </button>
    </template>
  </div>
</template>

<style scoped>
.wr { display: grid; gap: 8px; min-width: 0; }
.wr p { margin: 0; max-width: none; }
.case { display: grid; gap: 4px; width: 100%; min-width: 0; padding: 10px 2px; border: 0; border-top: 1px solid var(--line); background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.case:hover, .case:focus-visible { box-shadow: -8px 0 0 var(--hover), 8px 0 0 var(--hover); background: var(--hover); }
.q, .line { min-width: 0; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.empty-note { display: grid; gap: 6px; justify-items: start; padding: 18px 0; }
code { overflow-wrap: anywhere; word-break: break-all; }
</style>

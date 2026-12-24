<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { del, get } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";
import { took } from "../lib/evals";
import { figure, groupsOf, REPLAY, spread, VERDICT, type Replay, type ResultDetail } from "../lib/worlds";
import ReplayTimeline from "./ReplayTimeline.vue";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * One evaluation on a frozen library: the figures of every setup beside each other with what the difference is worth,
 * the whole report, and what the replays did step by step, two of them side by side.
 */
const props = defineProps<{ id: string }>();
const emit = defineEmits<{ back: []; dropped: [] }>();

const detail = ref<ResultDetail | null>(null);
const failed = ref("");
const view = ref<"figures" | "report" | "steps">("figures");
const left = ref(""), right = ref("");
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;

async function load() {
  const mine = ++seq;
  try {
    const d = await get<ResultDetail>(`/api/evals/results/${props.id}`);
    if (mine !== seq) return;
    detail.value = d;
    failed.value = "";
    left.value ||= d.replays[0]?.dir ?? "";
    clearTimeout(timer);
    if (!d.finishedAt && Date.now() - Date.parse(d.startedAt) < 2 * 86_400_000) timer = setTimeout(load, 15_000);
  } catch (e) { if (mine === seq) failed.value = (e as Error).message; }
}
watch(() => props.id, () => { detail.value = null; left.value = right.value = ""; view.value = "figures"; void load(); }, { immediate: true });
onBeforeUnmount(() => { seq++; clearTimeout(timer); });

const ran = computed(() => (detail.value?.finishedAt ? Date.parse(detail.value.finishedAt) - Date.parse(detail.value.startedAt) : 0));
const groups = computed(() => groupsOf(detail.value?.lines ?? []));
const name = (r: Replay) => [r.what, detail.value!.setups.length > 1 ? r.setup : "", `第 ${r.run} 次`, r.status === "done" ? took(r.ms ?? 0) : r.status ? REPLAY[r.status] : "没有结果"].filter(Boolean).join(" · ");
const options = computed(() => (detail.value?.replays ?? []).map((r) => ({ value: r.dir, label: name(r) })));
const views = computed(() => [{ value: "figures" as const, label: "对比" }, ...(detail.value?.report ? [{ value: "report" as const, label: "完整报告" }] : []), ...(detail.value?.replays.length ? [{ value: "steps" as const, label: "过程" }] : [])]);
const replay = (dir: string) => detail.value?.replays.find((r) => r.dir === dir);

async function drop() {
  if (!await confirmDialog("删掉这份评测结果？", { message: "报告和每次回放的产物都删掉，不能恢复。冻结库和考题不受影响。", okText: "删除", danger: true })) return;
  try { await del(`/api/evals/results/${props.id}`); emit("dropped"); } catch (e) { toast((e as Error).message, "error"); }
}
</script>

<template>
  <div class="rv">
    <div class="rv-head">
      <button type="button" class="btn ghost sm" @click="emit('back')">← 全部结果</button>
      <span class="spacer" />
      <button v-if="detail" type="button" class="btn ghost sm" @click="drop">删除</button>
    </div>
    <Skeleton v-if="!detail && !failed" :rows="5" />
    <p v-else-if="failed" class="muted small">{{ failed }}</p>
    <template v-else-if="detail">
      <h3>{{ detail.title }}</h3>
      <p class="muted small">{{ fmtTime(detail.startedAt) }} 开始<template v-if="ran > 1000">，用了 {{ took(ran) }}</template><template v-else-if="!detail.finishedAt">，还没有结果</template> · 库是 {{ fmtTime(detail.at) }} 时的样子<template v-if="detail.replays.length"> · 回放 {{ detail.replays.length }} 次</template></p>
      <p v-if="detail.error" class="danger small">{{ detail.error }}</p>
      <div v-if="detail.notes.length" class="notes small">
        <strong>先看这几处，再信下面的数</strong>
        <ul><li v-for="n in detail.notes" :key="n">{{ n }}</li></ul>
      </div>
      <UiSegmented v-if="views.length > 1" v-model="view" size="sm" aria-label="看哪一部分" :options="views" />

      <template v-if="view === 'figures'">
        <p v-if="!groups.length" class="muted small">还没有数。</p>
        <p v-else-if="detail.setups.length > 1" class="muted small">后面的都和“{{ detail.setups[0] }}”比；数的下面是几次里最低到最高，差距没有超过它的算“没分出来”。</p>
        <div v-for="g in groups" :key="g.name" class="table-wrap">
          <table class="totals" :style="{ '--setups': detail.setups.length }">
            <thead>
              <tr><th>{{ g.name }}</th><th v-for="s in detail.setups" :key="s">{{ s }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="l in g.lines" :key="l.key">
                <td>{{ l.label }}<span v-if="l.better === 'less'" class="muted">，越低越好</span></td>
                <td v-for="(s, i) in l.setups" :key="i">
                  <template v-if="s">
                    <strong class="mean">{{ figure(l, s.mean) }}</strong>
                    <span v-if="l.compared[i - 1]" class="verdict" :class="VERDICT[l.compared[i - 1]!.verdict].tone || 'muted'" :title="`和“${detail.setups[0]}”比。${VERDICT[l.compared[i - 1]!.verdict].why}`">{{ VERDICT[l.compared[i - 1]!.verdict].text }}</span>
                    <span v-if="spread(l, s)" class="muted range" :title="`${s.runs} 次里最低和最高`">{{ spread(l, s) }}</span>
                  </template>
                  <span v-else class="muted">没有</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
      <Markdown v-else-if="view === 'report'" :source="detail.report ?? ''" compact />
      <template v-else>
        <div class="pick">
          <UiSelect v-model="left" size="sm" width="min(360px, 100%)" aria-label="看哪一次回放" :options="options" />
          <span class="muted small">和</span>
          <UiSelect v-model="right" size="sm" width="min(360px, 100%)" aria-label="和哪一次对照" :options="[{ value: '', label: '不对照' }, ...options.filter((x) => x.value !== left)]" />
        </div>
        <div class="sides" :class="{ two: right }">
          <ReplayTimeline v-if="left" :key="left" :result="detail.id" :dir="left" :error="replay(left)?.error" />
          <ReplayTimeline v-if="right" :key="right" :result="detail.id" :dir="right" :error="replay(right)?.error" />
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.rv { display: grid; gap: 10px; min-width: 0; }
.rv p, .rv ul { margin: 0; max-width: none; }
.rv > .ui-seg { justify-self: start; }
.rv-head, .pick { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
h3 { margin: 0; font-size: 16px; font-weight: 650; overflow-wrap: anywhere; }
.danger { color: var(--danger); }
.ok { color: var(--ok); }
.notes { display: grid; gap: 4px; padding: 10px 14px; border-radius: 10px; background: var(--warn-soft); overflow-wrap: anywhere; }
.notes ul { padding-left: 18px; }
.table-wrap { overflow-x: auto; min-width: 0; }
/* The setups' columns stand under each other from one table to the next. */
.totals { width: 100%; min-width: calc(150px + var(--setups) * 112px); table-layout: fixed; border-collapse: collapse; font-size: 13px; }
.totals th, .totals td { padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
.totals th { font-weight: 500; font-size: 12px; color: var(--muted); }
.totals th:first-child { color: var(--ink); font-weight: 600; }
.totals th:first-child { width: 40%; }
.totals td:first-child { overflow-wrap: anywhere; }
.totals td:not(:first-child) { font-variant-numeric: tabular-nums; }
.range { display: block; font-size: 12px; }
.mean { margin-right: 6px; }
.verdict { display: inline-block; font-size: 12px; white-space: nowrap; }
.sides { display: grid; gap: 20px; min-width: 0; }
@media (min-width: 1100px) { .sides.two { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
</style>

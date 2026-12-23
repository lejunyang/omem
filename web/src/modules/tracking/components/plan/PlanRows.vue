<script setup lang="ts">
import { computed, ref } from "vue";
import { dayKey } from "../../../../lib/time";
import { fmtTime } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { day } from "../../lib/overview";
import { nameOf, type LinePlan, type PlanRow } from "../../lib/plan";
import SignalList from "../signals/SignalList.vue";

/** 线下面每件一行：现在在哪、谁负责、在等谁、外部单子、数据到几点。长的先列前几件；每行离屏时浏览器不画。 */
const props = defineProps<{ plan: LinePlan; space: string; busy: boolean }>();
const emit = defineEmits<{ wait: [row: PlanRow, id: string]; free: [row: PlanRow, id: string] }>();
const FIRST = 10;
const all = ref(false), adding = ref<string | null>(null);
const sorted = computed(() => [...props.plan.rows].sort((a, b) => Number(!!a.over) - Number(!!b.over)));
const shown = computed(() => (all.value ? sorted.value : sorted.value.slice(0, FIRST)));
const mayAdd = (r: PlanRow) => !r.over && (props.plan.can.edit || r.mine);
const others = (r: PlanRow) => props.plan.rows.filter(o => o.id !== r.id && !o.over && !r.waits.some(w => w.id === o.id) && !o.waits.some(w => w.id === r.id)).map(o => ({ value: o.id, label: nameOf(o) }));
function pick(r: PlanRow, id: string) { adding.value = null; emit("wait", r, id); }
const late = (r: PlanRow) => !r.over && !!r.due && r.due < dayKey(Date.now());
const stayed = (s: PlanRow["stages"][number]) => (s.stayedDays ? `停了 ${s.stayedDays} 个工作日` : "");
</script>

<template>
  <div class="rows">
    <div class="table" role="table" aria-label="线下面的事">
      <div class="tr th" role="row"><span role="columnheader">事项</span><span role="columnheader">现在在</span><span role="columnheader">负责人</span><span role="columnheader">在等</span><span role="columnheader">外部单子</span></div>
      <div v-for="r in shown" :key="r.id" class="tr" :class="{ over: r.over }" role="row">
        <span role="cell" class="lines">
          <router-link v-if="r.canOpen" :to="`/work/${r.id}`" class="title">{{ nameOf(r) }}</router-link>
          <a v-else-if="r.ticket" :href="r.ticket.link" target="_blank" rel="noreferrer" class="title">{{ nameOf(r) }}</a>
          <span class="muted small">{{ r.tier }}<template v-if="r.due">{{ r.tier ? " · " : "" }}<span :class="{ late: late(r) }">计划 {{ day(r.due) }}{{ late(r) ? "，已经过了" : "" }}</span></template></span>
          <SignalList :signals="r.signals" :space="space" :item-id="r.id" />
        </span>
        <span role="cell" class="lines">
          <span v-if="r.over">做完了</span>
          <template v-else><span v-for="s in r.stages" :key="s.id">{{ s.label }} <span class="muted">{{ stayed(s) }}</span></span><span v-if="!r.stages.length" class="muted">没挂外部单子</span></template>
        </span>
        <span role="cell">{{ r.owner ?? "没写负责人" }}</span>
        <span role="cell" class="lines waits">
          <span v-for="w in r.waits" :key="w.id" class="wait">先等「{{ nameOf(w) }}」<span class="muted">{{ w.days ? `${w.days} 个工作日了` : "" }}{{ w.origin === "ticket" ? " 外部单子上写的" : "" }}</span>
            <button v-if="w.removable" type="button" class="btn ghost sm icon" :disabled="busy" :aria-label="`不用等「${nameOf(w)}」`" title="不用等它" @click="emit('free', r, w.id)"><Icon name="x" :size="12" /></button>
          </span>
          <span v-if="r.waitingOn">等 {{ r.waitingOn }}</span>
          <UiSelect v-if="adding === r.id" :model-value="''" size="sm" :options="others(r)" placeholder="选要先等的那件" :aria-label="`「${nameOf(r)}」要先等哪件`" @change="id => pick(r, id)" />
          <button v-else-if="mayAdd(r) && others(r).length" type="button" class="lnk small add" :disabled="busy" @click="adding = r.id">＋ 先等哪件</button>
        </span>
        <span role="cell" class="lines">
          <a v-if="r.ticket" :href="r.ticket.link" target="_blank" rel="noreferrer">{{ r.ticket.kindLabel }} {{ r.ticket.key }}<Icon name="external" :size="11" /></a>
          <span v-if="r.ticket" class="muted small"><span v-if="r.unreadable" class="badge warn">读不到</span> {{ r.readAt ? `${r.unreadable ? "最后读到" : "数据到"} ${fmtTime(r.readAt)}` : "还没读到" }}</span>
        </span>
      </div>
    </div>
    <button v-if="sorted.length > FIRST" type="button" class="lnk small" @click="all = !all">{{ all ? "收起" : `再看 ${sorted.length - FIRST} 件` }}</button>
    <p v-if="plan.hidden" class="muted small">另有 {{ plan.hidden }} 件你没有权限看。</p>
  </div>
</template>

<style scoped>
.rows { display: grid; gap: 6px; min-width: 0; justify-items: start; }
.table { width: 100%; min-width: 0; font-size: 13px; }
.tr { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1.3fr) minmax(0, 0.8fr) minmax(0, 1.7fr) minmax(0, 1.2fr); gap: 4px 16px; padding: 9px 0; border-top: 1px solid var(--line); line-height: 1.5; content-visibility: auto; contain-intrinsic-size: auto 60px; }
.tr > span { min-width: 0; overflow-wrap: anywhere; }
.th { padding: 6px 0; border-top: 0; font-size: 12px; font-weight: 600; color: var(--muted); }
.lines { display: grid; align-content: start; justify-items: start; gap: 2px; }
.title { font-size: 14px; font-weight: 550; color: var(--ink); }
.late { color: var(--warn); }
.over .title { font-weight: 400; color: var(--muted); }
.wait .btn { height: 20px; width: 20px; vertical-align: middle; }
.add { color: var(--muted); }
.rows p { margin: 0; }
@media (max-width: 760px) {
  .th, .tr > span:empty { display: none; }
  .tr { grid-template-columns: minmax(0, 1fr); padding: 11px 0; }
}
</style>

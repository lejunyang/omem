<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../../../../api";
import { toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import RichText from "../../../../ui/RichText.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import type { Proposal } from "../../../improve/lib/proposals";
import { addRow, addStone, dropRow, dropStone, from, goalOptions, tableChanges, tableOf, tableProblem, waitable, type LinePlan, type Row, type Stone, type Table } from "../../lib/plan";
import DayPick from "./DayPick.vue";

/**
 * 提议页里的一张拆分表（docs/v2/loops/team-tracking.md 4.2）：一行一件，能增删、换人、改先后和里程碑；确认时把改过的整张交上去
 * （`take`，ProposalDetail 调）。已经有的事项只能改级别、先后和里程碑。
 */
const props = defineProps<{ proposal: Proposal; editable: boolean }>();
const lineId = (props.proposal.change as { lineId: string }).lineId;
const before = tableOf(props.proposal.change), table = ref<Table>(tableOf(props.proposal.change)), plan = ref<LinePlan | null>(null), error = ref("");
/** 能选的人、级别、列照这条线现在的样子。 */
async function load() {
  try { plan.value = await get<LinePlan>(`/api/tracking/-/lines/${encodeURIComponent(lineId)}/plan`); error.value = ""; } catch (e) { error.value = (e as Error).message; }
}
onMounted(load);
const edits = computed(() => (props.editable && plan.value?.choices ? plan.value.choices : null));
const said = computed(() => (props.editable ? tableChanges(before, table.value) : "")), problem = computed(() => (props.editable ? tableProblem(table.value) : ""));
function take(): { change?: unknown } | false {
  if (problem.value) return toast(problem.value, "error"), false;
  return said.value ? { change: table.value } : {};
}
defineExpose({ take, said });

const people = computed(() => (edits.value?.people ?? []).map(p => ({ value: p.id, label: p.name }))), tiers = computed(() => [{ value: "", label: "不定级" }, ...(edits.value?.tiers ?? []).map(t => ({ value: t.id, label: t.label }))]);
const goals = computed(() => goalOptions(edits.value?.columns ?? [])), stones = computed(() => [{ value: "", label: "不算进里程碑" }, ...table.value.milestones.map(m => ({ value: m.key, label: m.name.trim() || "（还没起名字）" }))]);
const personName = (id: string | null) => edits.value?.people.find(p => p.id === id)?.name ?? plan.value?.rows.find(r => r.id === id)?.owner ?? "";
const ownerOf = (r: Row) => (r.item ? plan.value?.rows.find(x => x.id === r.item)?.owner ?? personName(r.owner) : personName(r.owner));
const waitsOn = (r: Row) => waitable(table.value, r.key).map(x => ({ value: x.key, label: x.title.trim() || "（还没写标题）" }));
/** 线页上已经连着的，这里只写出来。 */
const already = (r: Row) => plan.value?.rows.find(x => x.id === r.item)?.waits.map(w => `「${w.title}」`).join("") ?? "";
const cites = (r: Row) => r.basis.map((b, i) => `[依据 ${i + 1}](${b})`).join("　");
const goal = (m: Stone) => (m.columns.length ? m.columns[0] : ""), setGoal = (m: Stone, id: string) => { m.columns = id ? from(edits.value!.columns, id) : []; };
const LABELS = ["谁来做", "级别", "计划哪天做完", "先等哪几件", "算进哪个里程碑"], made = computed(() => table.value.rows.filter(r => !r.item).length);
const opened = ref(new Set<string>());
function toggle(key: string) { if (!opened.value.delete(key)) opened.value.add(key); }
const label = (r: Row) => r.title.trim() || "这一件";
</script>

<template>
  <div class="split">
    <p v-if="proposal.state === 'applied'" class="small">已经一次建好，在 <router-link :to="`/work/${lineId}`">线页</router-link>上看。</p>
    <Skeleton v-if="!plan && !error" :rows="4" />
    <p v-else-if="!plan && editable" class="small">能选的人和级别没取到：{{ error }} <button type="button" class="lnk" @click="load">重试</button></p>
    <p v-if="editable" class="small muted">确认以后一次建好、挂到线下、连好先后，每个负责人收到一条“这几件分给你”。在那之前什么都不建。</p>

    <section aria-label="里程碑">
      <h3>里程碑</h3>
      <div v-for="m in table.milestones" :key="m.key" class="stone">
        <template v-if="edits">
          <input v-model="m.name" class="input" maxlength="60" placeholder="例如：提测" aria-label="里程碑的名字" />
          <DayPick v-model="m.due" :label="`“${m.name}”的日期`" />
          <UiSelect :model-value="goal(m)" :options="goals" :aria-label="`“${m.name}”到哪算到了`" @change="v => setGoal(m, v)" />
          <button type="button" class="btn ghost sm icon" :aria-label="`去掉里程碑“${m.name}”`" title="去掉" @click="dropStone(table, m.key)"><Icon name="trash" :size="13" /></button>
        </template>
        <span v-else>{{ m.name }}<span class="muted">{{ m.due ? ` · ${m.due}` : "" }}{{ m.columns.length ? ` · 到“${m.columns[0]}”` : "" }}</span></span>
      </div>
      <p v-if="!table.milestones.length" class="small muted">没有里程碑。</p>
      <button v-if="edits" type="button" class="btn ghost sm" @click="addStone(table)"><Icon name="plus" :size="13" />加一个里程碑</button>
    </section>

    <section aria-label="拆成哪几件">
      <h3>新拆 {{ made }} 件<span v-if="made < table.rows.length" class="muted">，另有 {{ table.rows.length - made }} 件已经有的</span></h3>
      <div v-if="edits" class="picks names small muted" aria-hidden="true"><span v-for="l in LABELS" :key="l">{{ l }}</span></div>
      <div v-for="r in table.rows" :key="r.key" class="piece" :class="{ have: r.item }">
        <div class="head">
          <span v-if="r.item" class="name">{{ r.title }}<span class="badge">已经有的</span></span>
          <input v-else-if="edits" v-model="r.title" class="input name" maxlength="200" placeholder="要做成什么" aria-label="标题" />
          <span v-else class="name">{{ r.title }}</span>
          <button v-if="edits && !r.item" type="button" class="btn ghost sm icon" :aria-label="`不拆「${label(r)}」`" title="去掉这一件" @click="dropRow(table, r.key)"><Icon name="trash" :size="13" /></button>
        </div>
        <div v-if="edits" class="picks">
          <div class="cell" :data-label="LABELS[0]"><span v-if="r.item" class="fixed">{{ ownerOf(r) || "没写负责人" }}</span>
            <UiSelect v-else :model-value="r.owner ?? ''" :options="people" placeholder="选一个人" :aria-label="`「${label(r)}」谁来做`" @change="v => { r.owner = v; }" /></div>
          <div class="cell" :data-label="LABELS[1]"><UiSelect :model-value="r.tier ?? ''" :options="tiers" :aria-label="`「${label(r)}」的级别`" @change="v => { r.tier = v || null; }" /></div>
          <div class="cell" :data-label="LABELS[2]"><span v-if="r.item" class="fixed">{{ r.due ?? "没写" }}</span>
            <DayPick v-else v-model="r.due" :label="`「${label(r)}」计划哪天做完`" /></div>
          <div class="cell" :data-label="LABELS[3]"><UiSelect v-model="r.waits" multiple :options="waitsOn(r)" placeholder="不用等别的" :aria-label="`「${label(r)}」要先等哪几件`" /></div>
          <div class="cell" :data-label="LABELS[4]"><UiSelect :model-value="r.milestone ?? ''" :options="stones" :aria-label="`「${label(r)}」算进哪个里程碑`" @change="v => { r.milestone = v || null; }" /></div>
        </div>
        <p v-else class="small muted">{{ [ownerOf(r), r.due && `计划 ${r.due}`, r.waits.length && `先等${r.waits.map(k => `「${table.rows.find(x => x.key === k)?.title}」`).join("")}`].filter(Boolean).join(" · ") }}</p>
        <p v-if="already(r)" class="small muted">已经在等{{ already(r) }}</p>
        <div v-if="!r.item" class="more small">
          <RichText v-if="r.basis.length" :text="cites(r)" />
          <span v-else class="muted">你自己加的，没有依据</span>
          <button type="button" class="lnk" :aria-expanded="opened.has(r.key)" @click="toggle(r.key)">{{ opened.has(r.key) ? "收起说明" : r.detail.trim() ? "看说明" : edits ? "写说明" : "" }}</button>
        </div>
        <template v-if="opened.has(r.key)">
          <textarea v-if="edits" v-model="r.detail" class="textarea" rows="3" maxlength="4000" :aria-label="`「${label(r)}」的说明`" placeholder="做什么、怎么算做完" />
          <p v-else class="small">{{ r.detail }}</p>
        </template>
      </div>
      <button v-if="edits" type="button" class="btn ghost sm" @click="addRow(table)"><Icon name="plus" :size="13" />加一件</button>
    </section>
    <p v-if="problem || said" class="small" :class="problem ? 'warn' : 'muted'" role="status">{{ problem || `你${said}` }}</p>
  </div>
</template>

<style scoped>
.split { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; }
.split section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.split section > .btn { justify-self: start; }
.split h3 { margin: 0; font-size: 15px; font-weight: 600; }
.split h3 .muted { font-weight: 400; }
.split p { margin: 0; overflow-wrap: anywhere; }
.stone { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; align-items: center; font-size: 13.5px; }
.piece { display: grid; grid-template-columns: minmax(0, 1fr); gap: 7px; padding: 11px 0; border-top: 1px solid var(--line); }
.head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.name { flex: 1; min-width: 0; font-size: 14px; font-weight: 550; overflow-wrap: anywhere; }
.name .badge { margin-left: 8px; font-weight: 400; }
.picks { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; align-items: center; }
.names { padding-top: 2px; }
.cell { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
.fixed { font-size: 13.5px; color: var(--ink-2); overflow-wrap: anywhere; }
.more { display: flex; flex-wrap: wrap; gap: 4px 14px; align-items: baseline; }
.warn { color: var(--warn); }
@media (max-width: 760px) {
  .picks { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stone { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; }
  .stone > .input { grid-column: 1 / 3; }
  .stone > .btn { grid-area: 1 / 3; }
  .stone > :nth-child(3) { grid-column: 2 / 4; }
  .names { display: none; }
  .cell { gap: 2px; align-content: start; }
  .cell::before { content: attr(data-label); font-size: 12px; color: var(--muted); }
}
</style>

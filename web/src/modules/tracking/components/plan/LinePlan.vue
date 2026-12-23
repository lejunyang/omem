<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { del, get, onServerEvent, onServerResync, post, put } from "../../../../api";
import { confirmDialog, promptDialog } from "../../../../lib/dialog";
import { toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { blockingText, BREAKDOWN_KIND, breakdownText, nameOf, type LinePlan, type Milestone, type PlanRow } from "../../lib/plan";
import MilestoneStrip from "./MilestoneStrip.vue";
import PlanRows from "./PlanRows.vue";

/**
 * 线页最上面那一块（docs/v2/loops/team-tracking.md 4.3）：里程碑进度，按现在的计划晚不晚，下面每件一行；拆成多件、并回一件事项也在
 * 这里。只在共同的线上有。
 */
const ProposalDetail = defineAsyncComponent(() => import("../../../improve/components/ProposalDetail.vue"));
const props = defineProps<{ lineId: string; space: string }>();
const emit = defineEmits<{ changed: [] }>();
const router = useRouter(), at = (path: string) => `/api/tracking/-/lines/${encodeURIComponent(props.lineId)}/${path}`;
const plan = ref<LinePlan | null>(null), error = ref(""), busy = ref(false), reading = ref<string | null>(null), strip = ref<InstanceType<typeof MilestoneStrip>>();
let seq = 0;
async function load() {
  const n = ++seq;
  try { const r = await get<LinePlan>(at("plan")); if (n === seq) { plan.value = r; error.value = ""; } }
  catch (e) { if (n === seq) error.value = (e as Error).message; }
}
watch(() => props.lineId, () => { plan.value = null; reading.value = null; void load(); }, { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent(e => {
  const b = plan.value?.breakdown;
  if (!(e.type === "changed" && e.entity === "item" || b && e.type === "ask" || e.type === "run" && e.runId === b?.run?.id)) return;
  clearTimeout(timer); timer = setTimeout(() => void load(), 600);
});
const resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; off(); resync(); clearTimeout(timer); });

async function act(step: () => Promise<LinePlan | void>, done?: string) {
  busy.value = true;
  try { const r = await step(); if (r) { ++seq; plan.value = r; } if (done) toast(done, "ok"); return true; }
  catch (e) { toast((e as Error).message, "error"); return false; }
  finally { busy.value = false; }
}
async function save(input: object, id: string | null, done: () => void) {
  if (await act(() => (id ? put<LinePlan>(at(`milestones/${id}`), input) : post<LinePlan>(at("milestones"), input)))) done();
}
async function drop(m: Milestone) {
  if (await confirmDialog(`去掉里程碑“${m.name}”？`, { message: "下面的事项都留着，只是不再按它算。", okText: "去掉", danger: true })) await act(() => del<LinePlan>(at(`milestones/${m.id}`)));
}
const wait = (r: PlanRow, id: string) => act(() => post<LinePlan>(at("waits"), { item: r.id, waitsFor: id }));
const free = (r: PlanRow, id: string) => act(() => del<LinePlan>(at(`waits/${r.id}/${id}`)));

async function split() {
  const note = await promptDialog("拆成多件", { message: "助手去读需求文档和群里的讨论，给你一张表：每行是一件，写谁做、先等哪件、算进哪个里程碑，带依据。你改好、确认了才会真的建。有要交代的写在下面，不写也行。", placeholder: "例如：先只拆后端，前端下周再说", okText: "让助手去拆" });
  if (note !== null) await act(async () => { await post(at("breakdown"), { note: note.trim() }); await load(); }, "助手去读材料了，拆好会放在这里");
}
async function fold() {
  const { title } = plan.value!.fold!;
  if (!(await confirmDialog("并回一件事项？", { message: `这条线结束，“${title}”回到单独一件，编号、时间线、单子和材料都不变，挂在线上的材料也抄过去。里程碑留在这条线上。7 天内能在那件事项上撤回。`, okText: "并回" }))) return;
  let id = "";
  if (await act(async () => { ({ id } = await post<{ id: string }>(at("fold"))); }, "并回去了")) await router.push(`/work/${id}`);
}
/** 同一张表始终是同一个对象：换了新的会重新取，正在改的就丢了。 */
const target = computed(() => reading.value && { kind: BREAKDOWN_KIND, id: reading.value });
const running = computed(() => ["queued", "running"].includes(plan.value?.breakdown?.run?.status ?? "")), said = computed(() => breakdownText(plan.value?.breakdown));
</script>

<template>
  <section class="plan" aria-label="里程碑和进度">
    <Skeleton v-if="!plan && !error" :rows="4" />
    <p v-else-if="!plan" class="small muted">进度没取到：{{ error }} <button type="button" class="lnk" @click="load">重试</button></p>
    <template v-else>
      <header>
        <h2>{{ plan.milestones.length ? "里程碑" : "进度" }}</h2>
        <span class="spacer" />
        <template v-if="plan.can.edit">
          <button type="button" class="btn ghost sm" :disabled="busy || !plan.rows.length" @click="strip!.add()"><Icon name="flag" :size="13" />加里程碑</button>
          <button v-if="!plan.breakdown!.proposal && !running" type="button" class="btn ghost sm" :disabled="busy" @click="split"><Icon name="plus" :size="13" />拆成多件</button>
          <button v-if="plan.fold" type="button" class="btn ghost sm" :disabled="busy" @click="fold">并回一件事项</button>
        </template>
      </header>
      <div v-if="said" class="told" :class="{ wants: plan.breakdown!.proposal }">
        <span>{{ said }}</span>
        <button v-if="plan.breakdown!.proposal" type="button" class="btn sm primary" @click="reading = plan!.breakdown!.proposal!.id">看拆分表</button>
        <router-link v-else :to="`/runs/${plan.breakdown!.run!.id}`" class="small">看运行</router-link>
      </div>
      <MilestoneStrip ref="strip" :plan="plan" :busy="busy" @save="save" @drop="drop" />
      <div v-if="plan.rows.length" class="numbers">
        <p>{{ plan.open }} 件没做完<template v-if="plan.columns.length">：{{ plan.columns.map(c => `${c.name} ${c.count}`).join(" · ") }}</template><span class="muted">　最近 7 天{{ plan.moved ? `动了 ${plan.moved} 件` : "没有动过" }}</span></p>
        <p v-for="b in plan.blocking.slice(0, 3)" :key="b.id" class="stuck"><router-link v-if="b.canOpen" :to="`/work/${b.id}`">{{ blockingText(b) }}</router-link><template v-else>{{ blockingText(b) }}</template></p>
        <p v-if="plan.blocking.length > 3" class="muted">还有 {{ plan.blocking.length - 3 }} 件也有人在等：{{ plan.blocking.slice(3).map(nameOf).join("、") }}</p>
      </div>
      <PlanRows v-if="plan.rows.length || plan.hidden" :plan="plan" :space="space" :busy="busy" @wait="wait" @free="free" />
      <p v-else class="muted small">下面还没有事项。{{ plan.can.edit ? "点“拆成多件”让助手照需求文档拆，或者在下面的“工作项”里一件件加。" : "" }}</p>
    </template>
    <ProposalDetail v-if="target" :target="target" @close="reading = null" @changed="load(); emit('changed')" @list="router.push('/evolution')" />
  </section>
</template>

<style scoped>
.plan { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; padding: 16px 18px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.plan header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.plan h2 { margin: 0; font-family: var(--serif); font-size: 18px; font-weight: 650; }
.plan p { margin: 0; }
.told { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; padding: 9px 12px; border-radius: 8px; background: var(--sunken); font-size: 13.5px; }
.told.wants { background: var(--accent-soft); }
.told > span { min-width: 0; overflow-wrap: anywhere; }
.numbers { display: grid; gap: 4px; font-size: 13.5px; overflow-wrap: anywhere; }
.stuck, .stuck a { color: var(--warn); }
@media (max-width: 760px) { .plan { padding: 14px; } }
</style>

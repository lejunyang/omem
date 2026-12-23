<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { get, onServerEvent, onServerResync } from "../../../../api";
import { relTime } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import ProposalDetail from "../../../improve/components/ProposalDetail.vue";
import type { Proposal, ProposalPage } from "../../../improve/lib/proposals";
import { flowLines, opened, pushLines, RANGES, share, signalLines, tagged, tierLines, type Effects } from "../../lib/effects";
import EffectTable from "./EffectTable.vue";

/**
 * 流程、推送、提醒和定级各有没有用（docs/v2/loops/team-tracking.md 第 14 节）：只摆数和怎么数的，不打分；同样的情况连着出现时
 * 宿主提议改模板或改设置，列在最下面，点开就能定。
 */
const props = defineProps<{ space: string }>();
const router = useRouter();
const days = ref(28), data = ref<Effects | null>(null), proposals = ref<Proposal[]>([]), reading = ref<Proposal["ref"] | null>(null), error = ref("");
let seq = 0;
async function load() {
  const n = ++seq, space = encodeURIComponent(props.space);
  try {
    const d = await get<Effects>(`/api/tracking/${space}/effects?days=${days.value}`);
    const pages = d.pending ? await Promise.all(d.kinds.map(kind => get<ProposalPage>(`/api/proposals?space=${space}&state=pending&kind=${kind}`))) : [];
    if (n === seq) { data.value = d; proposals.value = pages.flatMap(p => p.entries); error.value = ""; }
  } catch (e) { if (n === seq) error.value = (e as Error).message; }
}
onMounted(load);
watch(days, () => { data.value = null; void load(); });
const off = onServerEvent(e => { if (e.type === "ask" || e.type === "changed" && e.entity === "space") void load(); }), resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; off(); resync(); });

const flows = computed(() => (data.value ? flowLines(data.value) : [])), pushes = computed(() => (data.value ? pushLines(data.value) : [])), signals = computed(() => (data.value ? signalLines(data.value) : []));
const changed = computed(() => (data.value ? tagged(data.value.tiers.rows, "changed") : []));
const seen = ref<"" | "all" | "changed">("");
const graded = computed(() => (seen.value && data.value ? opened(seen.value === "all" ? data.value.tiers.rows : changed.value) : null));
</script>

<template>
  <div class="effects">
    <div class="top">
      <p class="muted small">照已经有的记录数出来的，点数字看是哪几条。{{ data ? `不到 ${data.few} 条的不给比例。` : "" }}</p>
      <UiSegmented v-model="days" size="sm" aria-label="看多久" :options="RANGES" />
    </div>
    <p v-if="error" class="err" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
    <Skeleton v-if="!data && !error" variant="lines" :rows="8" />
    <template v-if="data">
      <section aria-label="流程">
        <h2 class="section-title">流程</h2>
        <template v-if="flows.length">
          <p class="muted small">这段时间开始的需求走了哪份流程，步骤改在哪几处。每段花了多久在流程自己的页面上。</p>
          <EffectTable label="流程" first="哪份流程" :lines="flows" loose />
        </template>
        <p v-else class="muted none">这段时间没有需求开始走流程。</p>
      </section>

      <section aria-label="推送">
        <h2 class="section-title">推送</h2>
        <template v-if="pushes.length">
          <p class="muted small">推进有回应：{{ data.answerDays }} 个工作日内他答了、有人在群里回了它，或者那件需求有了新进展；还没到 {{ data.answerDays }} 个工作日的先不算。另外两种只数得到有没有人在群里回它，看了没回的数不出来。</p>
          <EffectTable label="推送" first="哪一种" :lines="pushes" />
        </template>
        <p v-else class="muted none">这段时间没有往群里发过。</p>
      </section>

      <section aria-label="提醒">
        <h2 class="section-title">提醒</h2>
        <template v-if="signals.length">
          <p class="muted small">有人管：出现以后 {{ data.actDays }} 个工作日内那件需求有了动静，或者提醒自己没有了；还没到 {{ data.actDays }} 个工作日的先不算。关掉、改过标准才没有的，不算“后来没有了”。</p>
          <EffectTable label="提醒" first="哪一种" :lines="signals" />
        </template>
        <p v-else class="muted none">这段时间没有给过提醒。</p>
      </section>

      <section aria-label="定级">
        <h2 class="section-title">定级</h2>
        <template v-if="data.tiers.rows.length">
          <p class="line">自动定过 <button type="button" class="lnk" :aria-expanded="seen === 'all'" @click="seen = seen === 'all' ? '' : 'all'">{{ data.tiers.rows.length }} 件</button>，后来有人改过
            <button v-if="changed.length" type="button" class="lnk" :aria-expanded="seen === 'changed'" @click="seen = seen === 'changed' ? '' : 'changed'">{{ changed.length }} 件</button><template v-else> 0 件</template><span class="muted small">（{{ share(changed.length, data.tiers.rows.length, data.few) }}）</span></p>
          <ul v-if="graded" class="graded">
            <li v-for="(r, n) in graded.list" :key="n"><router-link :to="r.to!">{{ r.title }}</router-link> <span class="muted small">{{ r.note }}</span></li>
            <li v-if="graded.hidden" class="muted small">{{ graded.list.length ? "另有" : "" }} {{ graded.hidden }} 件你没有权限看，只算进数里。</li>
          </ul>
          <EffectTable v-if="data.tiers.changes.length" label="改成了什么" first="改成了什么" :lines="tierLines(data)" />
        </template>
        <p v-else class="muted none">这段时间没有自动定过级。</p>
      </section>

      <section aria-label="待决定的提议">
        <h2 class="section-title">待决定的提议</h2>
        <ul v-if="proposals.length" class="proposals">
          <li v-for="p in proposals" :key="p.ref.kind + p.ref.id"><button type="button" class="lnk" @click="reading = p.ref">{{ p.title }}</button><span class="muted small">{{ relTime(p.createdAt) }}</span></li>
        </ul>
        <p v-if="data.pending > proposals.length" class="muted none">{{ proposals.length ? "另外还" : "" }}有 {{ data.pending - proposals.length }} 条在等能定的人决定。</p>
        <p v-if="!data.pending" class="muted none">现在没有。同一处步骤连着三件都这样改、一种推送连着四周没人理、一种提醒从来没人管、同一种改级满三次，才会在这里提一条。</p>
      </section>
    </template>
    <ProposalDetail v-if="reading" :target="reading" @close="reading = null" @changed="load" @list="router.push('/evolution')" />
  </div>
</template>

<style scoped>
.effects { display: grid; grid-template-columns: minmax(0, 1fr); gap: 28px; max-width: 920px; }
.top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; }
.effects p, .section-title { margin: 0; }
section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.err { color: var(--danger); }
.none, .line { font-size: 13.5px; }
.graded, .proposals { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; font-size: 13.5px; }
.graded { max-height: 320px; padding: 9px 12px; overflow-y: auto; border-radius: 8px; background: var(--sunken); }
.graded li { overflow-wrap: anywhere; }
.proposals li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; padding: 8px 0; border-top: 1px solid var(--line); }
.proposals .lnk { text-align: left; overflow-wrap: anywhere; }
</style>

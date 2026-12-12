<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { statsFigures, type UiDesignStats } from "../lib/uidesign";
import { state } from "../../../store";
import HelpText from "../../../components/HelpText.vue";
import Skeleton from "../../../components/Skeleton.vue";
import MetricRow from "../../../components/charts/MetricRow.vue";
import ShareChart from "../../../components/charts/ShareChart.vue";

/**
 * 数据 → omem 自己 → 编码与流程 → 界面设计 (`GET /api/uidesign/stats`, src/loops/uidesign/stats.ts): for each
 * brief, prototype and check, which way it went, how many rounds, how many findings and how long. A part
 * with nothing in the period says so instead of drawing an empty chart.
 */
const props = defineProps<{ from: string; to: string; space?: string }>();
const data = ref<UiDesignStats | null>(null);
const error = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  error.value = "";
  data.value = null;
  const q = new URLSearchParams({ from: props.from, to: props.to, ...(props.space ? { space: props.space } : {}) });
  try {
    const r = await get<UiDesignStats>(`/api/uidesign/stats?${q}`);
    if (n === seq) data.value = r;
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  }
}
watch(() => [props.from, props.to, props.space], load, { immediate: true });
// Cached per report (MetricRow redraws only when what it shows changes).
const figs = computed(() => (data.value ? statsFigures(data.value) : null));
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
</script>

<template>
  <div class="ud-ins">
    <div class="head">
      <h3>界面设计</h3>
      <HelpText>设计助理的简报、原型和界面检查各一块：每份简报怎么判断、用了多久，每个原型走的哪条路、几版才确认，检查挡住了多少、忽略了多少。这里只列数，不说明质量变好了没有。</HelpText>
    </div>
    <p v-if="error" role="alert" class="err">这一块没算出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!data || !figs" :rows="3" />
    <div v-else-if="figs.empty" class="never">
      <p class="muted small">这段时间{{ space ? `在${spaceName(space)}` : "" }}还没有界面设计的数据。设计助理交了简报、出了原型、或编码任务和走查跑了界面检查以后，这里会列出它们的数。</p>
      <RouterLink class="btn sm" to="/uidesign/specs">去看设计规范</RouterLink>
    </div>
    <template v-else>
      <section class="part">
        <h4>简报</h4>
        <p v-if="!figs.briefs" class="muted small">这段时间没有简报。</p>
        <template v-else>
          <div class="blocks">
            <MetricRow :items="figs.briefs" />
            <ShareChart v-if="figs.share" title="三种判断" :labels="figs.share.labels" :values="figs.share.values" unit="份" />
            <p v-else class="muted small">简报少于三份，先不画占比。</p>
          </div>
        </template>
      </section>
      <section class="part">
        <h4>原型</h4>
        <p v-if="!figs.protos" class="muted small">这段时间没有发起原型。</p>
        <MetricRow v-else :items="figs.protos" />
      </section>
      <section class="part">
        <h4>检查</h4>
        <p v-if="!figs.checks" class="muted small">这段时间没有界面检查。</p>
        <MetricRow v-else :items="figs.checks" />
      </section>
      <details class="how">
        <summary>怎么数的</summary>
        <ul>
          <li>按这段时间新建的简报、原型和检查数；日期按 UTC 的日子切。选了空间时，业务空间连同它下面的仓库一起算。</li>
          <li>“到确认平均几版”取第一次确认的那一版的版本号；“从发起到确认”是发起到第一次确认的时间。</li>
          <li>源码检查“挡住交付”数的是检查次数：同一项挡了三次就记三次。</li>
          <li>“忽略的问题”是这段时间被标成忽略的；“例外”是从检查页记成例外、给规范提的提议。</li>
          <li v-if="data.capped">数据很多，每个空间每类只数了最近的 2000 条。</li>
        </ul>
      </details>
    </template>
  </div>
</template>

<style scoped>
.ud-ins { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; min-width: 0; }
.head h3 { margin: 0; font-size: 15px; font-weight: 650; }
.part { display: flex; flex-direction: column; gap: 14px; min-width: 0; padding-top: 14px; border-top: 1px solid var(--line); }
.part h4 { margin: 0; font-size: 14px; font-weight: 600; color: var(--ink-2); }
.part p { margin: 0; }
.err { margin: 0; color: var(--danger); font-size: 13px; }
.never { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.never p { margin: 0; max-width: 40em; }
.blocks { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 32px; align-items: start; }
.how { font-size: 12px; color: var(--muted); }
.how summary { cursor: pointer; width: fit-content; }
.how ul { margin: 8px 0 0; padding-left: 1.3em; }
.how li { margin: 4px 0; max-width: 56em; line-height: 1.6; overflow-wrap: anywhere; }
@media (max-width: 760px) {
  .blocks { grid-template-columns: minmax(0, 1fr); gap: 24px; }
}
</style>

<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime } from "../../../../store";
import VirtualList from "../../../../ui/VirtualList.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import { methods, rank, skipped, type Label, type Report, type Row } from "../../lib/knowledge";
import EvidenceLink from "./EvidenceLink.vue";
const props = defineProps<{ report: Report }>();
const emit = defineEmits<{ show: [caseId: string] }>();
const tab = ref("all");
const lost = (r: Row) => !!r.previous?.complete10 && r.result?.complete10 === false;
const improved = (r: Row) => r.previous?.complete10 === false && !!r.result?.complete10;
const entered = (at?: number | null) => !!at && at <= 3;
const entryChange = (r: Row) => r.previous && r.result && r.result.complete10 !== null &&
  entered(r.previous.objectAt) !== entered(r.result.objectAt);
const changed = (r: Row) => lost(r) || improved(r) || entryChange(r);
const missing = (r: Row) => r.result?.complete10 === false;
const displayed = computed(() => props.report.rows.filter(r =>
  tab.value === "all" || (tab.value === "missed" ? missing(r) : tab.value === "changed" ? changed(r) : !r.result)));
const critical = computed(() => props.report.rows.filter(r => r.label?.critical && (lost(r) || entryChange(r) && !entered(r.result?.objectAt))).length);
const refs = (l: Label) => [...l.key.required.flatMap(g => g.anyOf), ...l.key.distractors];
const pct = (n: number) => (100 * n).toFixed(1) + "%";
const method = computed(() => methods.find(m => m.value === props.report.settings.arm)?.label);
const delta = computed(() => props.report.comparison?.complete10.difference);
const resultWord = (r: Row) => !r.result ? skipped(r) : r.result.complete10 === null ? "缺口题" :
  r.result.complete10 ? "已找齐" : r.result.returned ? "未找齐" : "没有结果";
</script>

<template>
  <section class="knowledge-result">
    <div class="muted small">{{ fmtTime(report.at) }} · {{ method }} · {{ report.settings.world ? "冻结于 " + fmtTime(report.settings.at!) : "当前可读的索引，内容可能随时间变化" }}</div>
    <div class="metrics">
      <div><strong>{{ report.totals.objects3 }} / {{ report.totals.tested }}</strong>前 3 个对象中找到目标</div>
      <div><strong>{{ report.totals.complete10 }} / {{ report.totals.tested }}</strong>前 10 条找齐依据</div>
      <div><strong>{{ report.totals.skipped }}</strong>未评分</div>
      <div><strong>{{ report.totals.p95Ms === null ? "—" : report.totals.p95Ms + " ms" }}</strong>检索耗时 P95</div>
    </div>
    <p v-if="report.rows.some(r => r.result?.entries)" class="small muted">对象按入口在前、原文在后的顺序去重。标题和问法只计入口，原文和核对过的引用才计依据。</p>
    <p v-if="report.totals.negative" class="small muted">{{ report.totals.negative }} 道缺口题只核对干扰项。没有有效依据时，检索分数无法判断回答是否误用。</p>
    <div v-if="report.comparison" class="comparison small">
      <strong>{{ report.comparison.paired }} 道可比</strong> · 前 3 新增 {{ report.comparison.objects3.gains.length }} 道，退出 {{ report.comparison.objects3.losses.length }} 道 · 新找齐 {{ report.comparison.complete10.gains.length }} 道，退步 {{ report.comparison.complete10.losses.length }} 道
      <template v-if="delta">。找齐比例的差值区间为 {{ pct(delta.low) }} 至 {{ pct(delta.high) }}（95%）{{ delta.told ? "。" : "，样本或差异不足以下结论。" }}</template>
      <p v-if="critical" class="warn-text">有 {{ critical }} 道标记为不可退步的题退步了。</p>
    </div>
    <UiSegmented size="sm" v-model="tab" aria-label="查看逐题结果" :options="[{value:'all',label:'全部'}, {value:'missed',label:'未找齐'}, {value:'skipped',label:'未评分'}, ...(report.comparison ? [{value:'changed',label:'有得失'}] : [])]" />
    <p v-if="!displayed.length" class="muted small">没有符合条件的结果。</p>
    <VirtualList v-else :items="displayed" :item-key="r => r.revision" :estimate="108">
      <template #default="{ item: row }">
        <article class="question">
          <div class="headline">
            <button v-if="row.label" class="linkish" type="button" @click="emit('show', row.label.caseId)">{{ row.label.query }}</button>
            <span v-else class="muted">这道题目前不可查看</span>
            <span class="small" :class="lost(row) || !row.result ? 'warn-text' : row.result.complete10 ? 'good' : 'muted'">{{ improved(row) ? "新找齐" : lost(row) ? "退步" : resultWord(row) }}</span>
          </div>
          <div v-if="row.label" class="small muted">
            {{ row.label.family }} · 第 {{ row.label.edition }} 版{{ row.label.critical ? " · 不可退步" : "" }}{{ row.label.mode === "work" ? " · 工作文件专查" : "" }}
            <template v-if="row.result"> · 返回 {{ row.result.returned }} 条 · {{ row.ms }} ms</template>
            <template v-if="row.stages?.length"> · {{ row.stages.join("、") }}</template>
          </div>
          <template v-if="row.result && row.label && !row.label.key.gap">
            <div class="small">目标对象 <span v-if="row.previous" class="muted">{{ rank(row.previous.objectAt) }} → </span>{{ rank(row.result.objectAt) }}　
              首条有效依据 <span v-if="row.previous" class="muted">{{ rank(row.previous.firstAt) }} → </span>{{ rank(row.result.firstAt) }}</div>
            <div v-if="row.result.entries" class="small muted">
              单看入口 {{ rank(row.result.entryAt) }} · 单看原文 {{ rank(row.result.originalAt) }} · 补充 {{ row.result.linked || 0 }} 处引用
            </div>
            <div v-for="(g,i) in row.label.key.required" :key="g.label" class="small" :class="(row.result.ranks[i] ?? 51) > 10 ? 'warn-text' : 'muted'">
              {{ g.label }} · <span v-if="row.previous">{{ rank(row.previous.ranks[i]) }} → </span>{{ rank(row.result.ranks[i]) }}
            </div>
          </template>
          <div v-if="row.result?.distractions.length" class="muted small">易误用的依据 · {{ row.result.distractions.map(rank).join("、") }}</div>
          <details v-if="row.label" class="small">
            <summary>核对依据</summary>
            <p>{{ row.label.note }}</p>
            <div v-for="(entry,i) in refs(row.label)" :key="i">
              <span class="muted">{{ i >= row.label.evidence.length - row.label.key.distractors.length ? "易误用" : "必要" }} · </span>
              <EvidenceLink :entry="entry" :title="row.label.evidence[i]?.title" />
              <span v-if="row.label.evidence[i]?.notice" class="warn-text"> · {{ row.label.evidence[i]?.notice }}，请核实</span>
              <span v-if="row.label.evidence[i]?.revision !== row.label.evidence[i]?.savedRevision" class="warn-text"> 原件已变</span>
            </div>
          </details>
        </article>
      </template>
    </VirtualList>
  </section>
</template>

<style scoped>
.knowledge-result { margin-top: 16px; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); padding: 14px 0; gap: 12px; color: var(--muted); font-size: 12px; }
.metrics strong { display: block; color: var(--ink); font-size: 19px; font-weight: 600; font-variant-numeric: tabular-nums; }
.comparison { margin-bottom: 12px; }
.question { display: grid; gap: 5px; padding: 14px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.headline { display: flex; align-items: baseline; gap: 8px; justify-content: space-between; }
.headline .small { flex-shrink: 0; }
.headline .linkish { font-weight: 600; color: var(--ink); text-align: left; }
.good { color: var(--ok); }
summary { cursor: pointer; color: var(--accent); }
@media(max-width: 680px) { .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>

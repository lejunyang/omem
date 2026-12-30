<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import type { WorkProduct } from "../lib/source-view";

const props = defineProps<{ product: WorkProduct }>();
const result = computed(() => props.product.result);
const open = ref(!!result.value && (!result.value.complete || result.value.definitionsChanged));
const count = computed(() => result.value?.planned ?? 0);
const done = computed(() => result.value?.done ?? 0);
const state = { done: "已完成", missing: "缺失", failed: "失败", pending: "未执行" };
const fileState = { current: "打开明细", unavailable: "无法核实", summary: "仅有汇总", expired: "已过期", changed: "原件已改", review: "需复核" };
const link = (ref: string) => "/sources/" + encodeURIComponent(ref.slice(4));
const runPath = (ref: string) => "/runs/" + encodeURIComponent(ref.slice(4));
</script>

<template>
  <section class="product" aria-label="产出与批次">
    <div v-if="product.firstRun || product.lastRun" class="row runs small">
      <RouterLink v-if="product.firstRun" :to="runPath(product.firstRun)">首次产出<template v-if="product.firstAt"> · {{ fmtTime(product.firstAt) }}</template></RouterLink>
      <RouterLink v-if="product.lastRun && product.lastRun !== product.firstRun" :to="runPath(product.lastRun)">最近改写 · {{ fmtTime(product.lastAt) }}</RouterLink>
    </div>
    <p v-if="product.expired" class="warn small">已过留存期，复用前请重新核对。</p>
    <template v-else-if="result">
      <button type="button" class="head" :aria-expanded="open" @click="open = !open">
        <strong>批次进度</strong>
        <span class="bar" aria-hidden="true"><i :style="{ width: (100 * done / count) + '%' }" /></span>
        <span class="numbers">{{ done }}/{{ count }} 已完成</span>
        <Icon :name="open ? 'down' : 'right'" :size="15" />
      </button>
      <p v-if="result.definitionsChanged" class="warn small">原口径已变或无法核实，请核对后再用这份报告。</p>
      <div v-if="open" class="details">
        <strong>{{ result.question }}</strong>
        <p class="muted">{{ result.scope }} · 截至 {{ result.as_of.includes("T") ? fmtTime(result.as_of, false) : result.as_of }}</p>
        <div v-if="result.previous || result.definitions.length" class="row links">
          <template v-for="(ref, index) in result.definitions" :key="index">
            <RouterLink v-if="ref.source && ref.state === 'current'" :to="link(ref.source)">口径 {{ index + 1 }}</RouterLink>
            <span v-else class="warn">口径 {{ index + 1 }} · {{ fileState[ref.state] }}</span>
          </template>
          <RouterLink v-if="result.previous?.source && result.previous.state === 'current'" :to="link(result.previous.source)">重算前的报告</RouterLink>
          <span v-else-if="result.previous" class="muted">前一版 · {{ fileState[result.previous.state] }}</span>
        </div>
        <p class="small muted">可回读原版明细 {{ result.currentFiles }} 批。{{ result.complete ? "" : "未完成的批次不计作零。" }}</p>
        <VirtualList :items="result.batches" :item-key="b => b.id" :estimate="36" class="batches">
          <template #default="{ item: b }">
            <div class="batch">
              <span>{{ b.id }}</span>
              <span :class="{ warn: b.state !== 'done' }">{{ state[b.state] }}{{ b.rows != null ? " · " + b.rows + " 行" : "" }}</span>
              <RouterLink v-if="b.file?.source && b.file.state === 'current'" :to="link(b.file.source)">打开明细</RouterLink>
              <span v-else class="muted">{{ b.file ? fileState[b.file.state] : "—" }}</span>
            </div>
          </template>
        </VirtualList>
      </div>
    </template>
  </section>
</template>

<style scoped>
.product { display: grid; gap: 10px; margin-bottom: 14px; max-width: 820px; font-size: 13px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.product p { margin: 0; }
.runs, .links { flex-wrap: wrap; gap: 6px 14px; }
.head { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 10px 12px; color: var(--ink); display: flex; align-items: center; gap: 10px; cursor: pointer; font: inherit; }
.head:hover { background: var(--hover); }
.bar { flex: 1; border-radius: 4px; background: var(--line); height: 5px; overflow: hidden; }
.bar i { display: block; background: var(--accent); height: 100%; border-radius: inherit; }
.numbers { font-variant-numeric: tabular-nums; color: var(--ink-2); }
.details { display: grid; gap: 6px; padding: 0 12px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
.batches { max-height: 216px; overflow: auto; }
.batch { display: grid; grid-template-columns: minmax(0, 1fr) minmax(74px, auto) minmax(70px, auto); gap: 10px; align-items: center; border-top: 1px solid var(--line); padding: 8px 0; font-variant-numeric: tabular-nums; }
.batch > :last-child { text-align: right; }
</style>

<script setup lang="ts">
import { computed, ref } from "vue";
import { type DiffLine, foldDiff } from "./code";

/**
 * 差异块（照 omem 网页 BehaviorChange / DiffFile 的做法）：删的红底带 −，加的绿底带 +；
 * 没变的行离改动远的折成“N 行没变 · 展开”，点了展开那一段。标题放 head 插槽。
 */
const props = withDefaults(defineProps<{ lines: DiffLine[]; context?: number }>(), { context: 1 });
const opened = ref(new Set<number>());
const segments = computed(() => foldDiff(props.lines, props.context));
function open(index: number): void {
  opened.value = new Set([...opened.value, index]);
}
const sign = { same: " ", add: "+", del: "−" } as const;
// 读屏用的“加：/删：”藏在 1px 的框里（ui-sr-only），标 data-overflow-ok：截图的溢出检查不把它当成被裁掉的字
const said = { same: "", add: "加：", del: "删：" } as const;
</script>

<template>
  <div class="ui-diff">
    <div v-if="$slots.head" class="ui-diff-head"><slot name="head" /></div>
    <template v-for="(segment, index) in segments" :key="index">
      <button v-if="segment.type === 'fold' && !opened.has(index)" type="button" class="ui-diff-fold" @click="open(index)">{{ segment.count }} 行没变 · 展开</button>
      <div v-for="(line, at) in segment.lines" v-else :key="at" class="ui-diff-line" :class="`is-${line.kind}`">
        <span class="ui-diff-sign" aria-hidden="true">{{ sign[line.kind] }}</span><span class="ui-sr-only" data-overflow-ok>{{ said[line.kind] }}</span><span>{{ line.text }}</span>
      </div>
    </template>
  </div>
</template>

<style>
.ui-diff {
  overflow: hidden;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.6;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
}
.ui-diff-head {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  padding: 5px 9px;
  color: var(--ink-2);
  font-family: var(--sans);
  font-size: 12px;
  border-bottom: 1px solid var(--line);
  background: var(--sunken);
}
.ui-diff-line {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  padding: 0 8px 0 4px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.ui-diff-sign {
  color: var(--muted);
  text-align: center;
}
.ui-diff-line.is-add {
  background: var(--ok-soft);
}
.ui-diff-line.is-add .ui-diff-sign {
  color: var(--ok);
}
.ui-diff-line.is-del {
  background: var(--danger-soft);
}
.ui-diff-line.is-del .ui-diff-sign {
  color: var(--danger);
}
.ui-diff-fold {
  display: block;
  width: 100%;
  padding: 2px 10px;
  color: var(--muted);
  font-family: var(--sans);
  font-size: 11.5px;
  text-align: left;
  border: 0;
  border-top: 1px dashed var(--line);
  border-bottom: 1px dashed var(--line);
  background: var(--sunken);
  cursor: pointer;
}
.ui-diff-fold:hover {
  color: var(--ink);
}
</style>

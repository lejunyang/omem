<script setup lang="ts">
import { computed } from "vue";
import { jsonLineTokens } from "./code";

/**
 * 代码 / JSON 块：等宽、浅底、横向滚动（wrap 时换行）。lang=json 时按键、字符串、数字、字面量着色
 * （颜色是图表的分类色，深浅色跟着 token 走）；lines 时带行号，start 是第一行的行号，mark 里的行号标红底（出错的那一行）。
 * 文字一律当文本画，不当 HTML。
 */
const props = withDefaults(defineProps<{ code: string; lang?: "json" | "text"; lines?: boolean; start?: number; mark?: number[]; wrap?: boolean; label?: string }>(), { lang: "text", start: 1 });
const rows = computed(() =>
  props.code.split("\n").map((text, index) => ({
    no: props.start + index,
    tokens: props.lang === "json" ? jsonLineTokens(text) : [{ kind: "text" as const, text }]
  }))
);
</script>

<template>
  <pre class="ui-code" :class="{ 'is-lines': props.lines, 'is-wrap': props.wrap }" :aria-label="props.label" tabindex="0"><span v-for="row in rows" :key="row.no" class="ui-code-line" :class="{ 'is-mark': props.mark?.includes(row.no) }"><i v-if="props.lines" aria-hidden="true">{{ row.no }}</i><span v-for="(token, index) in row.tokens" :key="index" :class="`t-${token.kind}`">{{ token.text }}</span>
</span></pre>
</template>

<style>
.ui-code {
  margin: 0;
  padding: 8px 10px;
  overflow-x: auto;
  color: var(--ink);
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.6;
  white-space: pre;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--sunken);
}
.ui-code.is-wrap {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.ui-code .t-key {
  color: var(--code-key);
}
.ui-code .t-str {
  color: var(--code-str);
}
.ui-code .t-num {
  color: var(--code-num);
}
.ui-code .t-lit {
  color: var(--code-lit);
}
.ui-code .t-punct {
  color: var(--muted);
}
.ui-code.is-lines {
  padding-left: 0;
}
.ui-code.is-lines .ui-code-line {
  position: relative;
  display: block;
  padding-left: 40px;
}
.ui-code.is-lines .ui-code-line > i {
  position: absolute;
  left: 0;
  width: 30px;
  color: var(--muted);
  font-style: normal;
  text-align: right;
  opacity: 0.75;
}
.ui-code .ui-code-line.is-mark {
  background: var(--danger-soft);
}
/* 一行等宽字（地址、选择器），长了省略，右边可放复制按钮 */
.ui-mono-line {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  padding: 3px 4px 3px 8px;
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 11.5px;
  border-radius: 6px;
  background: var(--sunken);
}
.ui-mono-line > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

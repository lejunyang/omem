<script setup lang="ts">
import { computed, ref } from "vue";
import HelpText from "../../../ui/HelpText.vue";
import { moduleOn } from "../../../lib/caps";
import { state } from "../../../store";
import QuietMessages from "./QuietMessages.vue";
import type { Section } from "../../../../../src/loops/insights/types";

/**
 * 后台任务那一节里的一小张表：近 7 天四个入口（规则、关注、持续跟进、有人找你）各出了什么结论，
 * 数的是处理记录的条数（src/loops/insights/yield.ts `verdicts7d`）。实例开着“一条消息只让一个入口答”时，
 * 下面多一行定了归属、被别的入口接手的条数。没有处理记录时整块不出现。本人点“没做什么”的数字能看是哪几条，标“这条该提醒我”。
 */
const props = defineProps<{ section: Section }>();

const ENTRIES = [{ key: "rule", label: "规则" }, { key: "watch", label: "关注" }, { key: "situation", label: "持续跟进" }, { key: "mention", label: "有人找你" }] as const;
const COLUMNS = [
  { key: "quiet", label: "没做什么" }, { key: "notify", label: "提醒了你" }, { key: "answered", label: "答了" },
  { key: "owner", label: "交给你定" }, { key: "escalate", label: "接着深查" }, { key: "unclassified", label: "未归类" },
] as const;

const verdicts = computed(() => props.section.verdicts7d);
const canMark = computed(() => state.me?.role === "owner" && moduleOn("intake"));
const opened = ref<(typeof ENTRIES)[number] | null>(null);
const claims = computed(() => (props.section.claims7d === undefined ? null : { claims: props.section.claims7d, handoffs: props.section.handoffs7d ?? 0 }));
</script>

<template>
  <div v-if="verdicts" class="verdicts" data-block="yield-verdicts">
    <div class="head">
      <h4>四个入口各出了什么结论</h4>
      <HelpText>统计近 7 天的处理记录。一条消息每经过一个入口或阶段就记一次，所以同一条可能在几格里都算。未归类是早先没写结论的行，和转发这类对不上这五种结论的处理。</HelpText>
    </div>
    <div class="table-scroll" tabindex="0" aria-label="四个入口近 7 天的结论">
      <table>
        <thead><tr><th scope="col">入口</th><th v-for="c in COLUMNS" :key="c.key" scope="col">{{ c.label }}</th></tr></thead>
        <tbody>
          <tr v-for="e in ENTRIES" :key="e.key">
            <th scope="row">{{ e.label }}</th>
            <td v-for="c in COLUMNS" :key="c.key" :class="{ zero: !verdicts[e.key][c.key] }">
              <button v-if="canMark && c.key === 'quiet' && verdicts[e.key].quiet" type="button" class="lnk" :aria-expanded="opened?.key === e.key" :aria-label="`看${e.label}没做什么的 ${verdicts[e.key].quiet} 行是哪些消息`" @click="opened = opened?.key === e.key ? null : e">{{ verdicts[e.key].quiet }}</button>
              <template v-else>{{ verdicts[e.key][c.key] }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="canMark && !opened" class="small muted">点“没做什么”下面的数字，看是哪几条；该提醒你的标出来，以后像它的会提醒。</p>
    <QuietMessages v-if="opened" :entry="opened.key" :label="opened.label" />
    <p v-if="claims" class="small muted">近 7 天 {{ claims.claims }} 条消息定了由谁答，其中 {{ claims.handoffs }} 条被放弃后由别的入口接手。</p>
  </div>
</template>

<style scoped>
.verdicts { display: grid; gap: 8px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; }
h4 { margin: 0; font-size: 13px; font-weight: 600; }
.verdicts > p { margin: 0; }
.table-scroll { overflow-x: auto; min-width: 0; max-width: 100%; }
table { border-collapse: collapse; width: 100%; max-width: 640px; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 6px; text-align: right; white-space: nowrap; }
th:first-child { text-align: left; }
thead th { font-weight: 500; color: var(--muted); }
tbody th { font-weight: normal; }
td.zero { color: var(--muted); }
/* Narrow: the column names take two lines so the six columns fit without scrolling. */
@media (max-width: 760px) {
  th, td { padding: 6px 3px; }
  thead th:not(:first-child) { white-space: normal; min-width: 2.2em; line-height: 1.3; }
}
</style>

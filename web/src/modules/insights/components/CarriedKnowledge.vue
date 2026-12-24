<script setup lang="ts">
import HelpText from "../../../ui/HelpText.vue";
import { num } from "../lib/report-layout";
import type { Section } from "../../../../../src/loops/insights/types";

/**
 * 知识用上了没有那一节里的表：提示里自动带上的每一种，带了几次、多少字，跑完的运行里后来用上几条、占几成
 * （src/kernel/base/diagnostics/injection-uses.ts）。还没有结论的写“还没记”，不写 0。
 */
type Row = NonNullable<Section["carried"]>[number];
defineProps<{ rows: Row[] }>();
const share = (use: NonNullable<Row["use"]>) => `${Math.round((1000 * use.used) / use.carried) / 10}%`;
</script>

<template>
  <div class="carried" data-block="carried-knowledge">
    <div class="head">
      <h4>提示里自动带上的，后来用上没有</h4>
      <HelpText>同一次运行里打开、引用、调用过，或者回扫读完说它帮上了忙，算用上。近况、焦点这类整段的分不出一条条，只有回扫说过的才计入。</HelpText>
    </div>
    <div class="table-scroll" tabindex="0" aria-label="自动带上的内容用上了多少">
      <table>
        <thead><tr><th scope="col">带上的内容</th><th scope="col">带了几次</th><th scope="col">字数</th><th scope="col">用上几条</th><th scope="col">占几成</th></tr></thead>
        <tbody>
          <tr v-for="r in rows" :key="r.id">
            <th scope="row">{{ r.label }}</th>
            <td>{{ num(r.times) }}</td>
            <td>{{ num(r.chars) }}</td>
            <template v-if="r.use"><td>{{ num(r.use.used) }}<span class="muted"> / {{ num(r.use.carried) }}</span></td><td>{{ share(r.use) }}</td></template>
            <td v-else colspan="2" class="muted">还没记</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.carried { display: grid; gap: 8px; min-width: 0; }
.head { display: grid; gap: 4px; max-width: 56em; }
h4 { margin: 0; font-size: 13px; font-weight: 600; }
.table-scroll { overflow-x: auto; min-width: 0; max-width: 100%; }
table { border-collapse: collapse; width: 100%; max-width: 760px; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--line); padding: 7px 10px 7px 0; text-align: right; white-space: nowrap; }
th:first-child { text-align: left; }
thead th { font-weight: 500; color: var(--muted); }
tbody th { font-weight: normal; white-space: normal; overflow-wrap: anywhere; min-width: 9em; }
</style>

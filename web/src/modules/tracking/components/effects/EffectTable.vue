<script setup lang="ts">
import { computed, ref } from "vue";
import { fmtTime } from "../../../../store";
import { opened, type Line } from "../../lib/effects";

/** 效果页签的一张小表：一行一种，每个数能点开看是哪几条。窄屏上每格前面写着它是什么。 */
const props = defineProps<{ label: string; first: string; lines: Line[]; /** 每行的格子不一样多、各写各的名字。 */ loose?: boolean }>();
const open = ref<string | null>(null);
const heads = computed(() => props.lines[0]?.cells.map(c => c.label) ?? []);
const id = (line: Line, i: number) => `${line.key} ${i}`;
const shown = (line: Line) => { const i = line.cells.findIndex((_, n) => id(line, n) === open.value); return i < 0 ? null : { label: line.cells[i].label, ...opened(line.cells[i].rows) }; };
</script>

<template>
  <div class="table" :class="{ loose }" role="table" :aria-label="label" :style="{ '--cells': heads.length }">
    <div v-if="!loose" class="tr th" role="row"><span role="columnheader">{{ first }}</span><span v-for="h in heads" :key="h" role="columnheader">{{ h }}</span></div>
    <div v-for="line in lines" :key="line.key" class="group" role="rowgroup">
      <div class="tr" role="row">
        <span class="name" role="rowheader"><router-link v-if="line.to" :to="line.to">{{ line.name }}</router-link><template v-else>{{ line.name }}</template><span v-if="line.sub" class="muted small">{{ line.sub }}</span></span>
        <span v-for="(c, i) in line.cells" :key="c.label" class="cell" role="cell">
          <span class="what muted">{{ c.label }}</span>
          <button v-if="c.rows.length" type="button" class="n" :aria-expanded="open === id(line, i)" :aria-label="`${line.name}，${c.label} ${c.rows.length}，看是哪几条`" @click="open = open === id(line, i) ? null : id(line, i)">{{ c.rows.length }}</button>
          <span v-else class="n zero">0</span>
          <span v-if="c.after" class="muted small">{{ c.after }}</span>
        </span>
      </div>
      <div v-if="shown(line)" class="rows" role="row">
        <div role="cell">
          <p class="small muted">{{ line.name }} · {{ shown(line)!.label }}</p>
          <ul v-if="shown(line)!.list.length">
            <li v-for="(r, n) in shown(line)!.list" :key="n"><router-link v-if="r.to" :to="r.to" class="title">{{ r.title }}</router-link><span v-else class="title">{{ r.title }}</span><span class="small muted">{{ fmtTime(r.at) }}<template v-if="r.note"> · {{ r.note }}</template></span></li>
          </ul>
          <p v-if="shown(line)!.hidden" class="small muted">{{ shown(line)!.list.length ? "另有" : "" }} {{ shown(line)!.hidden }} 条你没有权限看，只算进数里。</p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.table { min-width: 0; font-size: 13.5px; }
.tr { display: grid; grid-template-columns: minmax(0, 1.6fr) repeat(var(--cells), minmax(0, 1fr)); gap: 4px 14px; padding: 9px 0; line-height: 1.5; }
.group { border-top: 1px solid var(--line); }
.th { padding: 0 0 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
.tr > span { min-width: 0; overflow-wrap: anywhere; }
.name { display: grid; align-content: start; font-weight: 550; }
.name .small { font-weight: 400; }
.name a { color: var(--ink); }
.cell { display: grid; align-content: start; justify-items: start; gap: 1px; }
.what { display: none; font-size: 12.5px; }
.n { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-variant-numeric: tabular-nums; cursor: pointer; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
.n[aria-expanded="true"] { font-weight: 650; text-decoration-color: currentColor; }
.n.zero { color: var(--muted); text-decoration: none; cursor: default; }
.rows { margin: 0 0 10px; padding: 9px 12px; border-radius: 8px; background: var(--sunken); }
.rows p, .rows ul { margin: 0; }
.rows ul { display: grid; gap: 5px; max-height: 320px; margin-top: 4px; padding: 0; overflow-y: auto; list-style: none; }
.rows li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 10px; min-width: 0; overflow-wrap: anywhere; }
.rows li + li { padding-top: 5px; border-top: 1px solid var(--line); }
.title { color: var(--ink); }
.loose .tr { display: flex; flex-wrap: wrap; gap: 4px 24px; }
.loose .name { flex: 1 1 100%; }
.loose .cell { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 6px; }
.loose .what { display: inline; }
@media (max-width: 760px) {
  .tr.th { display: none; }
  .tr:not(.th) { display: flex; flex-wrap: wrap; gap: 4px 18px; }
  .name { flex: 1 1 100%; }
  .cell { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 6px; }
  .what { display: inline; }
}
</style>

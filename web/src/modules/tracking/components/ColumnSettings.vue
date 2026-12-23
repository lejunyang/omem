<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Icon from "../../../ui/Icon.vue";
import SetCard from "../../settings/components/SetCard.vue";
import StageRow from "./StageRow.vue";
import { columnIndex, placeStage, stageGroups, startColumns, type BoardColumn, type KnownStage, type Settings } from "../lib/settings";

/**
 * 看板分几列、每个阶段放在哪一列。没设过时先照插件的分组显示，点了“从这里开始改”才存；
 * 之后改的先留在页面上，点保存才算数。
 */
const props = defineProps<{ settings: Settings; busy: boolean; save: (columns: BoardColumn[]) => Promise<boolean> }>();
const copy = () => props.settings.columns.map(c => ({ name: c.name, stages: [...c.stages] }));
const columns = ref(copy());
// 存过的分列变了才换掉草稿：改别的设置也会重取，不能把还没保存的冲掉。
watch(() => JSON.stringify(props.settings.columns), () => { columns.value = copy(); });

const stages = computed(() => props.settings.stages);
const preview = computed(() => startColumns(stages.value));
const groups = computed(() => stageGroups(stages.value));
const key = (s: KnownStage) => `${s.kind} ${s.workflow} ${s.id}`;
const loose = computed(() => (columns.value.length ? stages.value.filter(s => columnIndex(columns.value, s) < 0) : []));
const labels = (i: number) => [...new Set(stages.value.filter(s => columnIndex(columns.value, s) === i).map(s => s.label))].join("、");
const place = (s: KnownStage, to: number) => { columns.value = placeStage(columns.value, stages.value, s, to); };
function move(i: number, by: number) {
  const next = [...columns.value];
  [next[i], next[i + by]] = [next[i + by], next[i]];
  columns.value = next;
}
const dirty = computed(() => JSON.stringify(columns.value) !== JSON.stringify(props.settings.columns));
const wrong = computed(() => {
  const names = columns.value.map(c => c.name.trim()), twice = names.find((n, i) => names.indexOf(n) !== i);
  return names.includes("") ? "有一列还没起名字" : twice ? `有两列都叫“${twice}”` : "";
});
</script>

<template>
  <SetCard title="看板分列">
    <template #help>总览的看板从左到右分几列，每列放外部系统的哪些阶段。列名和先后随意；没归列的阶段放在“其他”里，写它原来的名字。</template>

    <p v-if="!stages.length" class="set-link muted">还没读到单子。读到以后，单子会走到的阶段都列在这里。</p>
    <template v-else-if="!settings.columns.length">
      <div class="set-pad">
        <p class="note">还没有自己分过列，现在按插件给的分组显示成这样：</p>
        <ol class="preview"><li v-for="c in preview" :key="c.name"><strong>{{ c.name }}</strong><span class="muted">{{ stages.filter(s => s.column === c.name).map(s => s.label).join("、") }}</span></li></ol>
        <div><button type="button" class="btn sm" :disabled="busy" @click="save(preview)">从这里开始改</button></div>
      </div>
    </template>
    <template v-else>
      <section v-if="loose.length" class="set-pad loose" aria-label="还没归列的阶段">
        <strong>有 {{ loose.length }} 个状态还没归列，现在归在“其他”</strong>
        <StageRow v-for="s in loose" :key="key(s)" :stage="s" :columns="columns" :at="-1" where @place="to => place(s, to)" />
      </section>
      <div class="set-pad">
        <div v-for="(c, i) in columns" :key="i" class="column">
          <input v-model="c.name" class="input sm" maxlength="40" :aria-label="`第 ${i + 1} 列的名字`" placeholder="列名" />
          <span class="holds muted">{{ labels(i) || "还没有阶段" }}</span>
          <span class="acts">
            <button type="button" class="btn ghost sm icon" :disabled="!i" :aria-label="`“${c.name}”往前`" title="往前" @click="move(i, -1)"><Icon name="right" :size="13" class="up" /></button>
            <button type="button" class="btn ghost sm icon" :disabled="i === columns.length - 1" :aria-label="`“${c.name}”往后`" title="往后" @click="move(i, 1)"><Icon name="down" :size="13" /></button>
            <button type="button" class="btn ghost sm icon" :aria-label="`去掉“${c.name}”`" title="去掉这一列" @click="columns.splice(i, 1)"><Icon name="trash" :size="13" /></button>
          </span>
        </div>
        <div><button type="button" class="btn ghost sm" :disabled="columns.length >= 20" @click="columns.push({ name: '', stages: [] })"><Icon name="plus" :size="13" />加一列</button></div>
      </div>
      <section v-for="g in groups" :key="g.title" class="set-pad" :aria-label="g.title">
        <h4 class="section-title">{{ g.title }}</h4>
        <StageRow v-for="s in g.stages" :key="key(s)" :stage="s" :columns="columns" :at="columnIndex(columns, s)" @place="to => place(s, to)" />
      </section>
      <div v-if="dirty" class="bar" role="status">
        <span class="grow">{{ wrong || "改动还没保存" }}</span>
        <button type="button" class="btn ghost sm" @click="columns = copy()">放弃</button>
        <button type="button" class="btn primary sm" :disabled="busy || !!wrong" @click="save(columns)">保存</button>
      </div>
    </template>
  </SetCard>
</template>

<style scoped>
.note { margin: 0; font-size: 13px; color: var(--ink-2); }
.preview { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; font-size: 13.5px; }
.preview li { display: grid; grid-template-columns: minmax(80px, 140px) minmax(0, 1fr); gap: 12px; }
.preview li > * { min-width: 0; overflow-wrap: anywhere; font-weight: 500; }
.preview .muted { font-weight: 400; }
.loose { background: var(--warn-soft); }
.loose > strong { font-size: 13.5px; font-weight: 600; color: var(--warn); }
.column { display: grid; grid-template-columns: 180px minmax(0, 1fr) auto; align-items: center; gap: 4px 12px; }
.holds { font-size: 12.5px; overflow-wrap: anywhere; }
.acts { display: flex; }
.up { transform: rotate(-90deg); }
.section-title { margin: 0; }
.bar { position: sticky; bottom: 0; z-index: 1; display: flex; align-items: center; gap: 8px; padding: 10px 18px; border-top: 1px solid var(--line); border-radius: 0 0 var(--radius) var(--radius); background: var(--panel); font-size: 13px; }
.grow { flex: 1; min-width: 0; }
@media (max-width: 640px) {
  .column { grid-template-columns: minmax(0, 1fr) auto; }
  .holds { grid-column: 1 / -1; grid-row: 2; }
}
</style>

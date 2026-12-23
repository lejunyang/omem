<script setup lang="ts">
import { computed } from "vue";
import Icon from "../../../ui/Icon.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { conditionText, FIELDS, howLabel, howsOf, TICKET_FIELD, type Draft, type Row } from "../lib/tiers";

/** 什么情况直接算这一级：一行一条。画不成一行一条的只读着显示，存的时候原样留下。 */
const props = defineProps<{ fields: string[] }>();
const draft = defineModel<Draft>({ required: true });
const rows = computed({ get: () => draft.value.rows, set: v => { draft.value = { ...draft.value, rows: v }; } });

const fieldOptions = computed(() => [
  ...FIELDS, ...props.fields.map(f => ({ value: TICKET_FIELD + f, label: `单子上的“${f}”` })),
  { value: TICKET_FIELD, label: props.fields.length ? "单子上别的字段…" : "单子上的某个字段…" },
]);
const known = (field: string) => fieldOptions.value.some(o => o.value === field && o.value !== TICKET_FIELD);
const change = (i: number, patch: Partial<Row>) => { rows.value = rows.value!.map((r, at) => (at === i ? { ...r, ...patch } : r)); };
function look(i: number, field: string) {
  const { how } = rows.value![i];
  change(i, { field, how: howsOf(field).includes(how) ? how : howsOf(field)[0] });
}
const hint = (r: Row) => (r.how.endsWith("in") ? "几个词用顿号隔开" : r.field === "source" ? "来源或群的名字" : "比什么");
</script>

<template>
  <div class="conds">
    <div v-if="!rows" class="fixed">
      <p>{{ conditionText(draft.when!) }}</p>
      <span class="hint">这组条件套了几层，页面上只能看；保存别的改动时照原样留着。</span>
      <div><button type="button" class="btn ghost sm" @click="rows = []"><Icon name="x" :size="13" />去掉，重新写</button></div>
    </div>
    <template v-else>
      <UiSegmented v-if="rows.length > 1" :model-value="draft.mode" size="sm" class="mode" aria-label="几条之间怎么算" :options="[{ value: 'all', label: '都满足才算' }, { value: 'any', label: '满足一条就算' }]" @change="mode => (draft = { ...draft, mode })" />
      <div v-for="(r, i) in rows" :key="i" class="cond" :class="{ named: !known(r.field) }">
        <UiSelect :model-value="known(r.field) ? r.field : TICKET_FIELD" size="sm" width="100%" aria-label="看哪一项" :options="fieldOptions" @change="v => look(i, v)" />
        <input v-if="!known(r.field)" class="input sm which" maxlength="60" :value="r.field.slice(TICKET_FIELD.length)" placeholder="字段名，照单子上写的" aria-label="单子上的哪个字段" @change="e => look(i, TICKET_FIELD + (e.target as HTMLInputElement).value.trim())" />
        <UiSelect :model-value="r.how" size="sm" width="100%" aria-label="怎么比" :options="howsOf(r.field).map(h => ({ value: h, label: howLabel(h) }))" @change="how => change(i, { how })" />
        <input class="input sm" maxlength="500" :inputmode="r.field === 'repos' ? 'numeric' : undefined" :value="r.value" :placeholder="hint(r)" aria-label="比什么" @input="e => change(i, { value: (e.target as HTMLInputElement).value })" />
        <button type="button" class="btn ghost sm icon off" aria-label="去掉这一条" title="去掉这一条" @click="rows = rows.filter((_, at) => at !== i)"><Icon name="x" :size="13" /></button>
      </div>
      <div><button type="button" class="btn ghost sm" @click="rows = [...rows, { field: 'title', how: 'contains', value: '' }]"><Icon name="plus" :size="13" />加一条</button></div>
    </template>
  </div>
</template>

<style scoped>
.conds { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.mode { justify-self: start; }
.cond { display: grid; grid-template-columns: 180px 130px minmax(0, 1fr) auto; align-items: center; gap: 6px; }
.cond.named { grid-template-columns: 180px minmax(0, 1fr) 130px minmax(0, 1fr) auto; }
.fixed { display: grid; gap: 4px; font-size: 13px; }
.fixed p { margin: 0; }
@media (max-width: 640px) {
  .cond, .cond.named { grid-template-columns: 124px minmax(0, 1fr) 28px; }
  .cond + .cond { margin-top: 6px; padding-top: 12px; border-top: 1px dashed var(--line); }
  .cond > :deep(:first-child) { grid-column: 1 / 3; }
  .off { grid-column: 3; grid-row: 1; }
  .which { grid-column: 1 / -1; }
}
</style>

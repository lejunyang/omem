<script setup lang="ts">
import { computed } from "vue";
import Icon from "../../../../ui/Icon.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { levels, type Field, type KindPlan } from "../../../search/lib/plan";
import { searchRest, type SectionForm } from "../../lib/outline";
import { useSearchKinds } from "../../lib/outline-state";

/** 在这一栏里怎么查：一类内容一行，只写和平时不一样的。没写的照空间的检索方式。 */
const form = defineModel<SectionForm>({ required: true });
const kinds = useSearchKinds();
const FIELDS: { field: Field; label: string }[] = [{ field: "weight", label: "算几份" }, { field: "days", label: "只看最近" }, { field: "max", label: "最多几条" }, { field: "halfLife", label: "旧的往后排" }];
const rows = computed(() => Object.entries(form.value.search.kinds ?? {}).map(([name, k]) => ({ name, off: k === false, plan: (k === false ? { weight: 0 } : k) as KindPlan })));
const label = (name: string) => kinds.value.find(k => k.name === name)?.label ?? name;
/** 一类只写一行，别的行占着的不列。 */
const options = (name: string) => [
  ...(kinds.value.some(k => k.name === name) ? [] : [{ value: name, label: `${name}（没有或已关闭）` }]),
  ...kinds.value.filter(k => k.name === name || form.value.search.kinds?.[k.name] === undefined).map(k => ({ value: k.name, label: k.label, indent: k.in.length === 1 })),
];
const choices = (field: Field, now?: number) => [{ value: null as number | null, label: "照平时" }, ...levels(field, now)];
const free = computed(() => kinds.value.find(k => form.value.search.kinds?.[k.name] === undefined)?.name);
const put = (list: [string, KindPlan | false][]) => { form.value.search = { ...form.value.search, kinds: Object.fromEntries(list) }; };
const entries = () => Object.entries(form.value.search.kinds ?? {});
const add = () => put([...entries(), [free.value!, {}]]);
const remove = (name: string) => put(entries().filter(([n]) => n !== name));
const rename = (name: string, to: string) => put(entries().map(([n, k]) => [n === name ? to : n, k]));
function set(name: string, field: Field, value: number | null) {
  put(entries().map(([n, k]) => {
    if (n !== name) return [n, k];
    const next: KindPlan = { ...(k || {}) };
    if (value === null) delete next[field];
    else next[field] = value;
    return [n, next.weight === 0 ? false : next];
  }));
}
</script>

<template>
  <section class="search" aria-label="在这一栏里怎么查">
    <div class="row">
      <strong>在这一栏里怎么查</strong>
      <span class="spacer" />
      <button type="button" class="btn sm" :disabled="!free" @click="add">加一类</button>
    </div>
    <div class="small muted">只写和平时不一样的，别的照空间的检索方式。助手搜索时指定了这一栏才按它来，这一栏的页面总排在前面。</div>
    <div v-for="r in rows" :key="r.name" class="item">
      <div class="kind"><UiSelect :model-value="r.name" width="100%" :aria-label="`${label(r.name)}，换一类`" :options="options(r.name)" @update:model-value="v => rename(r.name, v)" /></div>
      <button type="button" class="btn sm icon ghost remove" :aria-label="`${label(r.name)}照平时查`" title="去掉" @click="remove(r.name)"><Icon name="trash" :size="14" /></button>
      <div class="how">
        <div v-for="f in FIELDS" :key="f.field" class="field"><span>{{ f.label }}</span><UiSelect :model-value="r.plan[f.field] ?? null" width="100%" size="sm" :disabled="r.off && f.field !== 'weight'" :aria-label="`${label(r.name)}，${f.label}`" :options="choices(f.field, r.plan[f.field])" @update:model-value="v => set(r.name, f.field, v)" /></div>
      </div>
    </div>
    <div v-if="searchRest(form.search)" class="small muted">这一栏还写过找法或重排，照原样留着。要改就对助手说。</div>
  </section>
</template>

<style scoped>
.search { container-type: inline-size; display: grid; gap: 10px; min-width: 0; grid-template-columns: minmax(0, 1fr); border-top: 1px solid var(--line); padding-top: 14px; }
.search strong { font-size: 14px; }
.item { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
.item + .item { padding-top: 10px; border-top: 1px solid var(--line); }
.how { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 10px; }
.how .field { gap: 2px; min-width: 0; }
.how .field > span { font-size: 12px; color: var(--muted); }
@container (min-width: 550px) {
  .kind { max-width: 280px; }
  .how { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
</style>

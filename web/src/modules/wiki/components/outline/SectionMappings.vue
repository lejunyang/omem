<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../../api";
import { openCitation, toast } from "../../../../store";
import UiSelect from "../../../../ui/UiSelect.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import Icon from "../../../../ui/Icon.vue";
import { checkModes, fieldKinds, formProblem, pageFields, sectionPatch, type Section, type SectionForm } from "../../lib/outline";

const props = defineProps<{ space: string; before: Section | null }>();
const form = defineModel<SectionForm>({ required: true });
const fields = Object.keys(pageFields) as (keyof typeof pageFields)[];
const modes = (Object.keys(checkModes) as (keyof typeof checkModes)[]).map(value => ({ value, label: checkModes[value] }));
const labels = { current: "已按模板写", extractable: "原页可提取", missing: "缺小节", unproven: "缺依据", conflict: "同名冲突" };
type Preview = {
  base: string; next?: string; affected?: { folder: string }[]; counts: Record<keyof typeof labels, number>;
  rows: { folder?: string; title: string; slug: string; fields: { field: keyof typeof pageFields; state: keyof typeof labels; from?: number; to?: number }[] }[];
};
const preview = ref<Preview>();
const busy = ref(false);
const error = ref("");
const old = computed(() => props.before?.mappings ?? []);
const changed = computed(() => {
  const items = form.value.mappings;
  const describe = (m: typeof items[number]) => `「${m.heading}」${checkModes[m.mode]}`;
  return fields.flatMap(f => {
    const a = old.value.find(m => m.field === f), b = items.find(m => m.field === f);
    if (!a || b && describe(a) === describe(b)) return [];
    return [`${pageFields[f]}从${describe(a)}${b ? "改为" + describe(b) : "改为不检查"}`];
  });
});
function add() {
  const field = fields.find(f => !form.value.mappings.some(m => m.field === f));
  if (field) form.value.mappings.push({ field, heading: pageFields[field], mode: "hint" });
}
let request = 0;
watch([() => props.space, () => props.before, form], () => {
  request++;
  preview.value = undefined;
  error.value = "";
  busy.value = false;
}, { deep: true });
async function inspect(after?: string) {
  const before = props.before;
  if (!before || busy.value) return;
  const problem = formProblem(form.value);
  if (problem) return toast(problem, "error");
  const turn = ++request;
  busy.value = true;
  error.value = "";
  try {
    const result = await post<Preview>(`/api/wiki/${encodeURIComponent(props.space)}/sections/${encodeURIComponent(before.id)}/preview`,
      { patch: sectionPatch(form.value, before), after });
    if (turn !== request) return;
    if (result.base !== before.base) throw new Error("栏目已改过，重新打开后再核对。");
    preview.value = result;
  } catch (e) {
    if (turn === request) error.value = (e as Error).message;
  } finally {
    if (turn === request) busy.value = false;
  }
}
</script>

<template>
  <section v-if="fieldKinds.includes(form.kind) || form.mappings.length" class="mappings" aria-label="小节检查">
    <div class="row">
      <strong>小节检查</strong>
      <span class="spacer" />
      <button v-if="!form.templateFrom" type="button" class="btn sm" :disabled="!fieldKinds.includes(form.kind) || form.mappings.length >= fields.length" @click="add">加一个字段</button>
    </div>
    <div v-if="!fieldKinds.includes(form.kind)" role="alert" class="small">专用页面按自己的模板写，请先移除这些字段。</div>
    <div v-else class="small muted">填正文里的小节名，去掉井号。只检查以后的写入，旧页不动。要求原文行段时，在该节引用本空间的材料。</div>
    <template v-if="form.templateFrom">
      <div v-for="m in form.mappings" :key="m.field" class="small">{{ pageFields[m.field] }} · 「{{ m.heading }}」{{ checkModes[m.mode] }}</div>
    </template>
    <template v-else>
      <div v-for="(m, i) in form.mappings" :key="i" class="binding">
        <UiSelect v-model="m.field" :aria-label="`第 ${i + 1} 个字段`" :options="fields.map(value => ({ value, label: pageFields[value], disabled: form.mappings.some(n => n !== m && n.field === value) }))" />
        <input v-model="m.heading" class="input" :aria-label="`${pageFields[m.field]}的小节名`" maxlength="80" placeholder="小节名" />
        <div class="requirement"><UiSelect v-model="m.mode" width="100%" :aria-label="`${pageFields[m.field]}的要求`" :options="modes" /></div>
        <button type="button" class="btn sm icon ghost remove" :aria-label="`不再检查${pageFields[m.field]}`" @click="form.mappings.splice(i, 1)"><Icon name="trash" :size="14" /></button>
      </div>
    </template>
    <div v-for="line in changed" :key="line" class="small">{{ line }}</div>
    <div v-if="before && (form.mappings.length || old.length)" class="row">
      <button type="button" class="btn sm" :disabled="busy" @click="inspect()">按现有页面预览</button>
      <button v-if="preview?.next" type="button" class="btn sm ghost" :disabled="busy" @click="inspect(preview.next)">下一批</button>
    </div>
    <div v-if="error" role="alert" class="small">{{ error }}</div>
    <Skeleton v-if="busy" />
    <template v-else-if="preview">
      <div v-if="preview.affected?.length" class="small muted">预览还包括 {{ preview.affected.map(s => s.folder).join("、") }} 下沿用这份写法的页面。</div>
      <div v-if="!preview.rows.length" class="small muted">这个栏目目前没有可预览的普通知识页。</div>
      <template v-else>
        <div class="small">本批 {{ preview.rows.length }} 页，按字段计数。能提取的内容要经作者核对并保存后才按字段提供。</div>
        <div class="counts small">
          <span v-for="(label, state) in labels" :key="state">{{ label }} <b>{{ preview.counts[state] }}</b></span>
        </div>
        <VirtualList class="results" :items="preview.rows" :item-key="r => r.slug" :estimate="68" v-slot="{ item }">
          <div class="entry small">
            <button type="button" class="link" @click="openCitation({ kind: 'page', space, slug: item.slug }, true)">{{ item.folder ? item.folder + " · " : "" }}{{ item.title }}</button>
            <div class="statuses muted">
              <span v-for="f in item.fields" :key="f.field">{{ pageFields[f.field] }} · {{ labels[f.state] }}<template v-if="f.from"> · 第 {{ f.from }}–{{ f.to }} 行</template></span>
            </div>
          </div>
        </VirtualList>
      </template>
    </template>
  </section>
</template>

<style scoped>
.mappings { container-type: inline-size; display: grid; gap: 10px; min-width: 0; grid-template-columns: minmax(0, 1fr); border-top: 1px solid var(--line); padding-top: 14px; }
.mappings strong { font-size: 14px; }
.binding { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto; gap: 6px; }
.binding > * { min-width: 0; }
.requirement { grid-row: 2; grid-column: 1 / 3; }
.remove { grid-column: 3; grid-row: 1; }
.counts, .statuses { display: flex; flex-wrap: wrap; gap: 4px 14px; }
.results { max-height: min(32vh, 320px); overflow-y: auto; }
.entry { border-top: 1px solid var(--line); padding: 8px 0; }
.entry button { text-align: left; overflow-wrap: anywhere; color: var(--accent); padding: 0; cursor: pointer; background: transparent; border: 0; font: inherit; }
.entry button:hover { text-decoration: underline; }
@container (min-width: 550px) {
  .binding { grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr) minmax(0, 1.4fr) auto; }
  .requirement { grid-column: 3; grid-row: 1; }
  .remove { grid-column: 4; }
}
</style>

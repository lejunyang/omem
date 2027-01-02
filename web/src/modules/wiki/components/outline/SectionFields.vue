<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../../api";
import { openCitation, toast } from "../../../../store";
import UiSelect from "../../../../ui/UiSelect.vue";
import WordTags from "../../../../ui/WordTags.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import Icon from "../../../../ui/Icon.vue";
import { checkModes, fieldChanges, fieldKinds, fieldText, fieldTypes, formProblem, sectionPatch, type Section, type SectionForm } from "../../lib/outline";

/** 这一栏的页面要写明什么：一项一行，名字自己起。`before` 是存过的栏目，有它才能按现有页面预览。 */
const props = defineProps<{ space: string; before: Section | null }>();
const form = defineModel<SectionForm>({ required: true });
const options = <K extends string>(labels: Record<K, string>) => (Object.keys(labels) as K[]).map(value => ({ value, label: labels[value] }));
const labels = { filled: "写了", empty: "没写", mistyped: "读不出来", unproven: "缺依据", conflict: "有同名小节" };
type Preview = {
  base: string; next?: string; affected?: { folder: string }[]; counts: Record<keyof typeof labels, number>;
  rows: { folder?: string; title: string; slug: string; fields: { name: string; state: keyof typeof labels; value?: string | number; from?: number; to?: number }[] }[];
};
const preview = ref<Preview>();
const busy = ref(false);
const error = ref("");
const changed = computed(() => props.before ? fieldChanges(props.before.fields, form.value) : []);
const add = () => { form.value.fields.push({ name: "", type: "text", options: [], check: "hint", heading: "" }); };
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
  <section v-if="fieldKinds.includes(form.kind) || form.fields.length" class="fields" aria-label="每页要写明什么">
    <div class="row">
      <strong>每页要写明什么</strong>
      <span class="spacer" />
      <button v-if="!form.templateFrom" type="button" class="btn sm" :disabled="!fieldKinds.includes(form.kind) || form.fields.length >= 20" @click="add">加一项</button>
    </div>
    <div v-if="!fieldKinds.includes(form.kind)" role="alert" class="small">专用页面按自己的模板写，请先去掉这些项。</div>
    <div v-else class="small muted">每项对应页面里的一个小节。写了以后能按它的值筛页面，例如生效日期在某天之后。只检查以后的写入，旧页不动。</div>
    <template v-if="form.templateFrom">
      <div v-for="f in form.fields" :key="f.name" class="small">{{ f.name }}：{{ fieldText(f) }}</div>
    </template>
    <template v-else>
      <div v-for="(f, i) in form.fields" :key="i" class="item">
        <input v-model="f.name" class="input name" :aria-label="`第 ${i + 1} 项叫什么`" maxlength="40" placeholder="如 生效日期" />
        <div class="type"><UiSelect v-model="f.type" width="100%" :aria-label="`${f.name || `第 ${i + 1} 项`}写成什么`" :options="options(fieldTypes)" /></div>
        <div class="check"><UiSelect v-model="f.check" width="100%" :aria-label="`${f.name || `第 ${i + 1} 项`}的要求`" :options="options(checkModes)" /></div>
        <button type="button" class="btn sm icon ghost remove" :aria-label="`去掉${f.name || `第 ${i + 1} 项`}`" @click="form.fields.splice(i, 1)"><Icon name="trash" :size="14" /></button>
        <input v-model="f.heading" class="input heading" :aria-label="`${f.name || `第 ${i + 1} 项`}写在哪个小节`" maxlength="80" :placeholder="`写在哪个小节，不填就是「${f.name || '同名小节'}」`" />
        <div v-if="f.type === 'choice'" class="choices"><WordTags v-model="f.options" :label="`添加${f.name || '这一项'}的选项`" placeholder="输入一个选项，按回车添加" :max="30" :max-length="40" /></div>
      </div>
    </template>
    <div v-for="line in changed" :key="line" class="small">{{ line }}</div>
    <div v-if="before && (form.fields.length || before.fields?.length)" class="row">
      <button type="button" class="btn sm" :disabled="busy" @click="inspect()">按现有页面预览</button>
      <button v-if="preview?.next" type="button" class="btn sm ghost" :disabled="busy" @click="inspect(preview.next)">下一批</button>
    </div>
    <div v-if="error" role="alert" class="small">{{ error }}</div>
    <Skeleton v-if="busy" />
    <template v-else-if="preview">
      <div v-if="preview.affected?.length" class="small muted">预览还包括 {{ preview.affected.map(s => s.folder).join("、") }} 下沿用这份写法的页面。</div>
      <div v-if="!preview.rows.length" class="small muted">这个栏目目前没有可预览的普通知识页。</div>
      <template v-else>
        <div class="small">本批 {{ preview.rows.length }} 页，按项计数。</div>
        <div class="counts small">
          <span v-for="(label, state) in labels" :key="state">{{ label }} <b>{{ preview.counts[state] }}</b></span>
        </div>
        <VirtualList class="results" :items="preview.rows" :item-key="r => r.slug" :estimate="68" v-slot="{ item }">
          <div class="entry small">
            <button type="button" class="link" @click="openCitation({ kind: 'page', space, slug: item.slug }, true)">{{ item.folder ? item.folder + " · " : "" }}{{ item.title }}</button>
            <div class="statuses muted">
              <span v-for="f in item.fields" :key="f.name">{{ f.name }} · {{ f.value ?? labels[f.state] }}<template v-if="f.value !== undefined && f.state !== 'filled'">（{{ labels[f.state] }}）</template><template v-if="f.from"> · 第 {{ f.from }}–{{ f.to }} 行</template></span>
            </div>
          </div>
        </VirtualList>
      </template>
    </template>
  </section>
</template>

<style scoped>
.fields { container-type: inline-size; display: grid; gap: 10px; min-width: 0; grid-template-columns: minmax(0, 1fr); border-top: 1px solid var(--line); padding-top: 14px; }
.fields strong { font-size: 14px; }
.item { display: grid; align-items: center; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 6px; }
.item > * { min-width: 0; }
.name { grid-column: 1 / 3; }
.remove { grid-column: 3; grid-row: 1; }
.heading, .choices { grid-column: 1 / 3; }
.counts, .statuses { display: flex; flex-wrap: wrap; gap: 4px 14px; }
.results { max-height: min(32vh, 320px); overflow-y: auto; }
.entry { border-top: 1px solid var(--line); padding: 8px 0; }
.entry button { text-align: left; overflow-wrap: anywhere; color: var(--accent); padding: 0; cursor: pointer; background: transparent; border: 0; font: inherit; }
.entry button:hover { text-decoration: underline; }
@container (min-width: 550px) {
  .item { grid-template-columns: minmax(0, 1.3fr) minmax(0, 0.8fr) minmax(0, 1.4fr) auto; }
  .name { grid-column: 1; }
  .remove { grid-column: 4; }
  .heading, .choices { grid-column: 1 / 4; }
}
</style>

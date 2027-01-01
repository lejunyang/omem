<script setup lang="ts">
import { computed } from "vue";
import Icon from "../../../../ui/Icon.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import WordTags from "../../../../ui/WordTags.vue";
import type { SectionForm } from "../../lib/outline";
import { useContentKinds } from "../../lib/outline-state";
import FolderPick from "./FolderPick.vue";

/** 打开这一栏时另外列出什么：一类一行，条件都用控件选。有哪些类别、各能按什么挑，由服务端说。 */
defineProps<{ space: string }>();
const form = defineModel<SectionForm>({ required: true });
const kinds = useContentKinds();
const kindOf = (kind: string) => kinds.value.find(k => k.kind === kind);
const options = (kind: string) => [...kinds.value.filter(k => !k.off || k.kind === kind).map(k => ({ value: k.kind, label: k.off ? `${k.label}（已关闭）` : k.label })),
  ...(kindOf(kind) ? [] : [{ value: kind, label: kind }])];
const DAYS = [{ value: 0, label: "不限时间" }, { value: 7, label: "一周内改过" }, { value: 30, label: "一个月内改过" }, { value: 90, label: "三个月内改过" }, { value: 365, label: "一年内改过" }];
const days = (n: number) => DAYS.some(d => d.value === n) ? DAYS : [...DAYS, { value: n, label: `${n} 天内改过` }];
const statuses = (kind: string) => [{ value: "", label: "没结束的" }, ...(kindOf(kind)?.statuses ?? []).map(s => ({ value: s, label: s }))];
const first = computed(() => kinds.value.find(k => !k.off && !form.value.contents.some(c => c.kind === k.kind))?.kind ?? kinds.value.find(k => !k.off)?.kind);
const add = () => { if (first.value) form.value.contents.push({ kind: first.value, title: [], status: "", days: 0, under: "" }); };
/** 换了类别，上一类才有的条件不留着。 */
function change(i: number, kind: string) {
  const c = form.value.contents[i], to = kindOf(kind);
  form.value.contents[i] = { ...c, kind, status: to?.statuses?.includes(c.status) ? c.status : "", under: to?.under ? c.under : "" };
}
</script>

<template>
  <section class="contents" aria-label="打开时另外列出">
    <div class="row">
      <strong>打开时另外列出</strong>
      <span class="spacer" />
      <button type="button" class="btn sm" :disabled="!first || form.contents.length >= 12" @click="add">加一类</button>
    </div>
    <div class="small muted">打开这一栏时现查，和页面列在一起，只列各人看得到的。助手打开这一栏也能看到。</div>
    <div v-for="(c, i) in form.contents" :key="i" class="item">
      <div class="kind"><UiSelect :model-value="c.kind" width="100%" :aria-label="`第 ${i + 1} 类列什么`" :options="options(c.kind)" @update:model-value="v => change(i, v)" /></div>
      <button type="button" class="btn sm icon ghost remove" :aria-label="`不再列${kindOf(c.kind)?.label ?? c.kind}`" @click="form.contents.splice(i, 1)"><Icon name="trash" :size="14" /></button>
      <div v-if="kindOf(c.kind)?.under" class="wide"><FolderPick v-model="c.under" :space="space" :label="`${kindOf(c.kind)!.label}在哪个目录下`" /></div>
      <div v-if="kindOf(c.kind)?.statuses" class="status"><UiSelect v-model="c.status" width="100%" aria-label="状态" :options="statuses(c.kind)" /></div>
      <div class="days"><UiSelect v-model="c.days" width="100%" aria-label="多久内改过" :options="days(c.days)" /></div>
      <div class="wide"><WordTags v-model="c.title" label="标题含哪些字" placeholder="标题含哪些字，不填就都列" :max="10" :max-length="60" /></div>
      <div v-if="kindOf(c.kind)?.hint" class="wide small muted">{{ kindOf(c.kind)!.hint }}</div>
    </div>
  </section>
</template>

<style scoped>
.contents { container-type: inline-size; display: grid; gap: 10px; min-width: 0; grid-template-columns: minmax(0, 1fr); border-top: 1px solid var(--line); padding-top: 14px; }
.contents strong { font-size: 14px; }
.item { display: grid; align-items: start; grid-template-columns: minmax(0, 1fr) auto; gap: 6px; }
.item > * { min-width: 0; }
.kind { grid-column: 1; }
.remove { grid-column: 2; grid-row: 1; }
.status, .days, .wide { grid-column: 1; }
@container (min-width: 550px) {
  .item { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) auto; }
  .kind, .status, .days { grid-column: auto; grid-row: 1; }
  .remove { grid-column: 4; }
  .wide { grid-column: 1 / 4; }
}
</style>

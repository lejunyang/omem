<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { get, post } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { openCitation, toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { fieldKinds, type Section } from "../../lib/outline";

type Row = { title: string; slug: string; example: boolean; orphan: boolean; revision?: string };
type Inventory = { total: number; pending: number; orphans: number; base: string; rows: Row[]; after?: string; matches: number };
/** `expanded`：进来就是为了归栏，直接展开。 */
const props = defineProps<{ space: string; sections: Section[]; editable: boolean; expanded?: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const open = ref(false);
const query = ref("");
const result = ref<Inventory>();
const picked = ref<string[]>([]);
const target = ref("");
const loading = ref(false);
const busy = ref(false);
const error = ref("");
const cursor = ref<string[]>([""]);
const path = computed(() => `/api/wiki/${encodeURIComponent(props.space)}/sections/filing`);
const options = computed(() => props.sections.filter(s => s.kind === "case" || fieldKinds.includes(s.kind))
  .map(s => ({ value: s.id, label: s.name, hint: s.kind === "case" ? "案例" : "普通知识页" })));
const destination = computed(() => props.sections.find(s => s.id === target.value));
const selected = computed(() => result.value?.rows.filter(p => picked.value.includes(p.slug)) ?? []);
const fits = (row: Row) => !!row.revision && !!destination.value && (destination.value.kind === "case") === row.example;
watch(target, () => { picked.value = []; });
let seq = 0;
async function load() {
  const mine = ++seq;
  result.value = undefined;
  error.value = "";
  picked.value = [];
  if (!open.value) return;
  loading.value = true;
  const params = new URLSearchParams({ q: query.value.trim(), after: cursor.value.at(-1) ?? "" });
  try {
    const data = await get<Inventory>(`${path.value}?${params}`);
    if (mine === seq) result.value = data;
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
function first() {
  cursor.value = [""];
  void load();
}
watch([open, () => props.sections.map(s => s.base).join(",")], first);
onMounted(() => { open.value = !!props.expanded; });
onBeforeUnmount(() => { ++seq; });

async function file() {
  const data = result.value, to = destination.value, mine = seq;
  if (!to || !data || !props.editable || busy.value || !selected.value.length || !selected.value.every(fits)) return;
  const pages = selected.value.map(({ slug, revision }) => ({ slug, revision }));
  if (!await confirmDialog(`将 ${pages.length} 页归入「${to.name}」？`, {
    message: "这次只标记所属栏目，保留路径、正文、问法和引用。开启自动整理后，助理会再检查页面位置。", okText: "确认归栏",
  }) || mine !== seq || to.id !== target.value) return;
  busy.value = true;
  error.value = "";
  try {
    const saved = await post<{ count: number }>(path.value, { section: to.id, base: data.base, pages });
    if (mine !== seq) return;
    toast(`${saved.count} 页已归入「${to.name}」`, "ok");
    emit("changed");
    first();
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <details class="filing" :open="open" @toggle="open = ($event.target as HTMLDetailsElement).open">
    <summary>检查旧页归属</summary>
    <div class="content">
      <p class="small muted">只看本空间可归栏的普通知识页和案例。可按标题或路径筛选，点击标题核对原文。</p>
      <form class="row" @submit.prevent="first">
        <input v-model="query" class="input" aria-label="筛选待归栏页" placeholder="标题或目录路径" maxlength="200" :disabled="busy" />
        <button class="btn sm" :disabled="busy">筛选</button>
      </form>
      <p v-if="error" role="alert" class="small error">{{ error }} <button type="button" class="btn ghost sm" @click="first">刷新清单</button></p>
      <Skeleton v-if="loading" :rows="3" variant="lines" />
      <template v-else-if="result">
        <p class="small" role="status">共 {{ result.total }} 页，已归栏 {{ result.total - result.pending }} 页，待归栏 {{ result.pending }} 页。<template v-if="result.orphans">其中 {{ result.orphans }} 页的原栏目已删除。</template></p>
        <p v-if="result.pending && !result.rows.length" class="small muted">没有符合条件的待归栏页。</p>
        <template v-if="result.rows.length">
          <div v-if="editable && options.length" class="target">
            <UiSelect v-model="target" :options="options" :disabled="busy" placeholder="选择目标栏目" aria-label="目标栏目" />
            <button type="button" class="btn sm primary" :disabled="busy || !selected.length" @click="file">归入所选栏目（{{ selected.length }}）</button>
          </div>
          <p v-if="editable" class="small muted">{{ !options.length ? "先添加一个普通知识或案例栏目。" : destination ? (destination.kind === "case" ? "可以勾选案例。" : "可以勾选普通知识页。") : "先选目标栏目，再勾选相应类型的页面。归栏不会移动页面。" }}</p>
          <div class="rows">
            <div v-for="p in result.rows" :key="p.slug" class="record">
              <UiCheckbox v-if="editable && options.length" v-model="picked" :aria-label="`选择${p.title}`" :value="p.slug" :disabled="busy || !fits(p)" />
              <div>
                <button type="button" class="link" @click="openCitation({ kind: 'page', space, slug: p.slug }, true)">{{ p.title }}</button>
                <p class="small muted">{{ p.example ? "案例" : "知识页" }} · {{ p.slug }}{{ p.orphan ? " · 原栏目已删除" : "" }}{{ p.revision ? "" : " · 页面已变化，请先同步" }}</p>
              </div>
            </div>
          </div>
          <div class="row wrap">
            <span class="small muted">符合筛选 {{ result.matches }} 页</span>
            <span class="spacer" />
            <button v-if="cursor.length > 1" type="button" class="btn sm" :disabled="busy" @click="cursor.pop(); load()">上一批</button>
            <button v-if="result.after" type="button" class="btn sm" :disabled="busy" @click="cursor.push(result.after); load()">下一批</button>
          </div>
        </template>
      </template>
    </div>
  </details>
</template>

<style scoped>
.filing {
  font-size: 14px;
  color: var(--ink);
}
summary { cursor: pointer; font-weight: 600; }
.content {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  margin-top: 10px;
}
p { margin: 0; line-height: 1.6; }
.error { color: var(--danger); }
.input { flex: 1; min-width: 0; }
.target { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr) auto; }
.rows { overflow: auto; max-height: min(340px, 45vh); }
.record {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 0;
  border-top: 1px solid var(--line);
  overflow-wrap: anywhere;
}
.record > div { min-width: 0; }
.link {
  padding: 0;
  font: inherit;
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
  color: var(--accent);
  background: none;
  border: none;
}
.link:hover { text-decoration: underline; }
@media (max-width: 600px) {
  .target { grid-template-columns: minmax(0, 1fr); }
}
</style>

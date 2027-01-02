<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { get, post } from "../../../../api";
import { toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import { contentText, listsKind, templateSlots, sectionMatches, type OutlineSet, type Section } from "../../lib/outline";
import { useContentKinds } from "../../lib/outline-state";

const props = defineProps<{ space: string; current: Section[]; disabled: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const sets = ref<OutlineSet[] | null>(null);
const error = ref("");
const busy = ref(false);
const chosen = ref<string[]>([]);
type Row = { key: string; value: string; section: Section & { base: string } };
const groups = computed(() => sets.value?.map(({ key, name, plugin, sections }) => ({
  key, name, plugin, rows: sections.map(section => ({ key, value: `${key}/${section.id}`, section })),
})) ?? []);
const search = ref("");
const contentKinds = useContentKinds();
const shown = computed(() => groups.value.map(group => ({
  ...group, rows: group.rows.filter(r => sectionMatches(r.section, search.value, contentKinds.value, [group.name, group.plugin ?? ""])),
})).filter(g => g.rows.length));
const values = computed(() => new Set(chosen.value));
const has = (row: Row) => values.value.has(row.value);
const selected = computed(() => groups.value.flatMap(g => g.rows.filter(has)));
const current = computed(() => templateSlots(props.current));
const selection = computed(() => templateSlots(selected.value.map(r => r.section)));
function blocked(row: Row) {
  return current.value.conflict(row.section)
    || (has(row) ? "" : selection.value.conflict(row.section).replace("已有同名栏目", "已选同名栏目"));
}
const invalid = computed(() => selected.value.some(r => !!blocked(r)));
const canAdd = (rows: Row[]) => rows.some(r => !has(r) && !blocked(r));
function choose(rows: Row[]) {
  const next = new Set(chosen.value);
  if (!canAdd(rows)) {
    for (const row of rows) next.delete(row.value);
  } else {
    const slots = templateSlots([...props.current, ...selected.value.map(r => r.section)]);
    for (const row of rows) if (!slots.conflict(row.section)) {
      slots.add(row.section);
      next.add(row.value);
    }
  }
  chosen.value = [...next];
}

let seq = 0;
onBeforeUnmount(() => { ++seq; });
async function load() {
  const mine = ++seq;
  sets.value = null;
  chosen.value = [];
  error.value = "";
  try {
    const result = await get<OutlineSet[]>("/api/wiki/outlines");
    if (mine === seq) sets.value = result;
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  }
}
void load();
async function add() {
  if (busy.value || props.disabled || !selected.value.length || invalid.value) return;
  error.value = "";
  busy.value = true;
  const mine = ++seq;
  const picks = selected.value.map(({ key, section: { id, base } }) => ({ key, id, base }));
  try {
    await post(`/api/wiki/${encodeURIComponent(props.space)}/sections/template`, { picks });
    if (mine !== seq) return;
    toast(`已添加 ${picks.length} 个栏目`, "ok");
    emit("changed");
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    if (mine === seq) busy.value = false;
  }
}
</script>

<template>
  <section class="templates" aria-label="选择栏目">
    <p class="small muted">按用户会问的问题选栏目。添加后可单独修改，已有栏目和页面都保留。</p>
    <p v-if="error" role="alert" class="small error">{{ error }} <button type="button" class="btn ghost sm" @click="load">重载模板</button></p>
    <Skeleton v-if="!sets && !error" variant="lines" :rows="3" />
    <input v-if="sets && (sets.length > 2 || sets.some(s => s.sections.length > 12))" v-model="search" class="input" placeholder="按模板名、栏目名、目录或问法筛选" aria-label="筛选模板栏目" />
    <p v-if="sets && !shown.length" class="small muted">没有匹配的栏目。</p>
    <details v-for="(group, i) in shown" :key="group.key" class="group" :open="shown.length <= 3 || i === 0">
      <summary>
        <strong>{{ group.name }}</strong>
        <span class="small muted">{{ !group.plugin ? "内置" : group.name === group.plugin ? "插件" : `插件 · ${group.plugin}` }} · {{ group.rows.length }} 栏</span>
      </summary>
      <div class="list">
        <button type="button" class="btn ghost sm all" :disabled="disabled || busy || (!canAdd(group.rows) && !group.rows.some(has))" @click="choose(group.rows)">
          {{ canAdd(group.rows) || !group.rows.some(has) ? "全选可用栏目" : "取消本组选择" }}
        </button>
        <div v-for="row in group.rows" :key="row.value" class="choice">
          <UiCheckbox v-model="chosen" :value="row.value" :aria-label="row.section.name" :disabled="disabled || busy || (!has(row) && !!blocked(row))">
            <strong>{{ row.section.name }}</strong>
          </UiCheckbox>
          <div class="small">
            <p>{{ row.section.answers }}</p>
            <p v-if="row.section.contents" class="muted">另外列出　{{ row.section.contents.map(c => contentText(c, contentKinds)).join("、") }}</p>
            <span v-if="blocked(row)" class="muted">{{ blocked(row) }}</span>
            <details v-else class="more">
              <summary>查看写法</summary>
              <p>目录 {{ row.section.folder }}/{{ row.section.recheck ? ` · 每 ${row.section.recheck} 天复查` : "" }}</p>
              <p v-if="row.section.collect">收哪些内容　{{ row.section.collect }}</p>
              <p v-if="row.section.skip">哪些不收　{{ row.section.skip }}</p>
              <div class="example">{{ row.section.body }}</div>
            </details>
          </div>
        </div>
      </div>
    </details>
    <div v-if="sets" class="submit">
      <span class="small muted" role="status">已选 {{ selected.length }} 栏<template v-if="selected.some(r => listsKind(r.section, 'definitions')) && !props.current.some(s => listsKind(s, 'definitions'))">，添加后本空间将收录数据口径</template></span>
      <button type="button" class="btn primary sm" :disabled="busy || disabled || !selected.length || invalid" @click="add">{{ busy ? "正在添加…" : "添加所选栏目" }}</button>
    </div>
  </section>
</template>

<style scoped>
.templates, .list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  font-size: 14px;
  color: var(--ink);
  overflow-wrap: anywhere;
}
p { margin: 0; max-width: none; }
.error { color: var(--danger); }
summary { cursor: pointer; }
summary span { margin-left: 8px; }
.group {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 12px 14px;
}
.list { gap: 0; }
.all { justify-self: start; margin: 4px 0; }
.choice {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
  align-items: start;
  gap: 8px;
  padding-block: 10px;
  border-top: 1px solid var(--line);
}
.choice:last-child { padding-bottom: 0; }
.choice p, .example { color: var(--ink-2); line-height: 1.65; }
.choice strong { font-size: 13px; font-weight: 600; }
.more > summary { color: var(--accent); width: fit-content; margin-top: 3px; }
.more p { margin-top: 6px; }
.example { margin-top: 8px; padding: 10px; white-space: pre-wrap; background: var(--sunken); border-radius: 6px; }
.submit {
  position: sticky;
  bottom: -18px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 0 14px;
  border-top: 1px solid var(--line);
  background: var(--panel);
}
@media (max-width: 600px) {
  .choice { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .choice > div { padding-left: 25px; }
}
</style>

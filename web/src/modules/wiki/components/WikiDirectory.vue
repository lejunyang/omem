<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get } from "../../../api";
import { capIn, featureOn, kindOn } from "../../../lib/caps";
import { openCitation, relTime } from "../../../store";
import CopyReference from "../../../ui/citations/CopyReference.vue";
import Icon from "../../../ui/Icon.vue";
import RichText from "../../../ui/RichText.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import { definitionGaps, type DefinitionLayout } from "../../insights/lib/metrics";
import { profileAspect as aspects, withRefs, type ProfileFact } from "../../profiles/lib/findings";
import { readableIds } from "../../work/lib/work";

type Tab = "definitions" | "people" | "lines";
type Row = { id: string; title: string; href?: string } & (
  | { system: string; table?: string; confirmed: string | null; aliases: string[]; pending: number; layout: DefinitionLayout | null }
  | { type: "chat" | "person"; facts: Omit<ProfileFact, "by">[] }
  | { updatedAt: string; status: "open" | "waiting" | "snoozed" }
);
const props = defineProps<{ space: string; name: string }>();
const emit = defineEmits<{ navigate: [] }>();
const tabs = computed(() => {
  const sources = kindOn("sources") && capIn("sources.view", props.space);
  const list: { value: Tab; label: string }[] = [];
  if (sources && featureOn("metrics", "definitions") && capIn("metrics.view", props.space)) list.push({ value: "definitions", label: "数据口径" });
  if (sources && kindOn("people")) list.push({ value: "people", label: "画像" });
  if (featureOn("lines") && kindOn("items") && capIn("items.view", props.space)) list.push({ value: "lines", label: "工作线" });
  return list;
});
const labels = computed(() => tabs.value.map(t => t.label).join(" · "));
const hint: Record<Tab, string> = {
  definitions: "查本空间的口径原文。可以搜完整表名、别名和常见问法。",
  people: "只列依据全在本空间、你能读取且仍有效的人物和群聊画像。",
  lines: "查看本空间还在推进、等待或暂缓的工作线。点击标题查看详情。",
};
const stateText = { open: "进行中", waiting: "等待中", snoozed: "暂缓" };
const active = ref<Tab>();
const rows = ref<Row[]>();
const error = ref("");
const filter = ref("");
let seq = 0;
async function load() {
  const mine = ++seq, tab = active.value;
  rows.value = undefined;
  error.value = "";
  if (!tab) return;
  try {
    const data = await get<Row[]>(`/api/wiki/${encodeURIComponent(props.space)}/directory/${tab}`);
    if (seq === mine) rows.value = data;
  } catch (e) {
    if (seq === mine) error.value = (e as Error).message;
  }
}
watch([active, () => props.space, labels], () => {
  if (active.value && !tabs.value.some(t => t.value === active.value)) active.value = undefined;
  filter.value = "";
  void load();
}, { flush: "sync" });
onBeforeUnmount(() => { ++seq; });
const filtered = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return (rows.value ?? []).filter(r => {
    if (!q) return true;
    const terms = "system" in r ? [r.system, r.table, ...r.aliases, ...(r.layout?.examples ?? [])]
      : "facts" in r ? [r.type === "chat" ? "群聊" : "人物", ...r.facts.map(f => f.text)] : [stateText[r.status]];
    return [r.title, ...terms].some(t => t?.toLowerCase().includes(q));
  });
});
function navigate() {
  active.value = undefined;
  emit("navigate");
}
</script>

<template>
  <button v-if="tabs.length" class="entry" type="button" aria-haspopup="dialog" @click="active = tabs[0].value">
    <Icon name="book" :size="14" /><span>{{ labels }}</span>
  </button>
  <SideSheet v-if="active" :label="labels" tag="空间资料" :width="620" @close="active = undefined">
    <template #head><strong class="ellipsis">{{ name }}</strong></template>
    <div class="directory">
      <UiSegmented v-model="active" aria-label="资料类型" :options="tabs" />
      <p class="small muted">{{ hint[active] }}</p>
      <div class="row">
        <input v-model="filter" class="input" aria-label="筛选空间资料" placeholder="筛选" />
        <span v-if="rows" class="small muted count">{{ filtered.length }} / {{ rows.length }}</span>
      </div>
      <p v-if="error" class="small error">{{ error }} <button class="btn ghost sm" type="button" @click="load">重试</button></p>
      <Skeleton v-else-if="!rows" :rows="5" variant="lines" />
      <p v-else-if="!filtered.length" class="small muted">{{ filter.trim() ? "没有符合条件的记录。" : "本空间暂时没有可见的记录。" }}</p>
      <VirtualList v-else :key="active + filter" :items="filtered" :item-key="(r: Row) => r.id" :estimate="96">
        <template #default="{ item: r }">
          <article>
            <div class="row">
              <button v-if="'system' in r" type="button" class="link" @click="openCitation({ kind: 'source', id: r.id }, true)">{{ r.title }}</button>
              <template v-else-if="'facts' in r"><span class="badge">{{ r.type === "chat" ? "群聊" : "人物" }}</span><strong>{{ r.title }}</strong></template>
              <router-link v-else class="link" :to="`/${capIn('work.view', space) ? 'work' : 'items'}/${r.id}`" @click="navigate">{{ r.title }}</router-link>
              <CopyReference compact :label="`复制引用 · ${r.title}`" :href="r.href" />
            </div>
            <template v-if="'system' in r">
              <code v-if="r.table && r.title !== r.table">{{ r.table }}</code>
              <p class="small muted">
                <template v-if="r.system">{{ r.system }} · </template>{{ r.confirmed ? `上次确认 ${r.confirmed}` : "未记录确认日期" }}
                <span v-if="r.pending" class="badge warn">{{ r.pending }} 处待确认</span>
              </p>
              <p v-if="r.layout?.gaps.length" class="small muted">{{ r.layout.gaps.map((key: keyof typeof definitionGaps) => definitionGaps[key]).join(" · ") }}</p>
              <p v-if="r.layout?.examples.length" class="small example">{{ r.layout.examples[0] }}</p>
            </template>
            <template v-else-if="'facts' in r">
              <div v-for="fact in r.facts" :key="fact.id" class="small">
                <span class="muted">{{ aspects[fact.aspect] }}　</span><RichText :text="withRefs(readableIds(fact.text), fact.refs)" :holder="`pf:${fact.id}`" />
              </div>
            </template>
            <template v-else>
              <span class="small muted">{{ stateText[r.status] }} · {{ relTime(r.updatedAt) }}更新</span>
            </template>
          </article>
        </template>
      </VirtualList>
    </div>
  </SideSheet>
</template>

<style scoped>
.entry {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 5px 8px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--ink-2);
  font: inherit;
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
}
.entry:hover { background: var(--hover); }
.directory, article { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
article {
  padding: 14px 0;
  border-top: 1px solid var(--line);
  gap: 6px;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.65;
}
p { margin: 0; max-width: none; }
.error { color: var(--danger); }
.example { color: var(--ink-2); }
.count { white-space: nowrap; font-variant-numeric: tabular-nums; }
.input { min-width: 0; flex: 1; }
.link {
  min-width: 0;
  text-align: left;
  font-size: 15px;
  font-weight: 600;
  overflow-wrap: anywhere;
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  color: var(--accent);
}
.link:hover { text-decoration: underline; }
</style>

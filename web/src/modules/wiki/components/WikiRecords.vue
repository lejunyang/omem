<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { plainLine } from "../../../lib/plain";
import { pageRoute } from "../../../lib/wiki-references";
import { relTime, state } from "../../../store";
import RichText from "../../../ui/RichText.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import { definitionGaps, type DefinitionGap } from "../../insights/lib/metrics";
import { itemStatusLabel } from "../../work/lib/work";
import type { RecordSummary } from "../lib/records";

const props = defineProps<{ space: string; folder: string; rows: RecordSummary[] }>();
const spaceName = computed(() => state.spaces.find(s => s.id === props.space)?.name ?? props.space);
const labels: Record<string, string> = { "~definitions": "数据口径", "~profiles": "人物与群聊画像", "~lines": "工作线" };
const path = computed(() => props.folder.split("/").map((name, i, parts) => ({
  slug: parts.slice(0, i + 1).join("/"), title: i ? name : labels[name] ?? name,
})));
const title = computed(() => path.value.at(-1)!.title);
const isDefinitions = computed(() => path.value[0].slug === "~definitions");
const records = computed(() => props.rows.filter(row => row.slug.startsWith(props.folder + "/")));
const query = ref(""), gap = ref<DefinitionGap | "">("");
const pendingOnly = ref(false), verifyOnly = ref(false);
watch([() => props.space, () => props.folder], () => {
  query.value = gap.value = "";
  pendingOnly.value = verifyOnly.value = false;
});

const issueLabels = { short: "缺少完整表名", multiple: "可能写了多张表", duplicate: "完整表名重复", shared: "短名或别名重合" };
const needsName = (row: RecordSummary) => row.nameIssues?.some(issue => issue !== "shared");
const verifyCount = computed(() => records.value.filter(needsName).length);
const pendingCount = computed(() => records.value.filter(row => row.pending).length);
const gapOptions = computed(() => [
  { value: "" as const, label: "全部写法 " + records.value.length },
  ...(Object.keys(definitionGaps) as DefinitionGap[]).map(value => ({
    value, label: definitionGaps[value] + " " + records.value.filter(r => r.layout?.gaps.includes(value)).length,
  })),
]);
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》\s]/g, "");
const status = (r: RecordSummary) => r.status && (itemStatusLabel[r.status] ?? r.status);
const matches = computed(() => {
  const term = normalize(query.value);
  const list = records.value.filter(r => {
    if (pendingOnly.value && !r.pending || verifyOnly.value && !needsName(r)) return false;
    if (gap.value && !r.layout?.gaps.includes(gap.value)) return false;
    return !term || [r.title, r.group, r.table, r.summary, status(r), ...r.keywords, ...(r.layout?.examples ?? [])]
      .some(s => s && normalize(s).includes(term));
  });
  const exact = term.includes(".") && list.filter(r => r.table && normalize(r.table) === term);
  return exact && exact.length ? exact : list;
});
</script>

<template>
  <article class="article wiki-records">
    <div class="crumbs small muted">
      <router-link :to="`/wiki/${encodeURIComponent(space)}`">{{ spaceName }}</router-link>
      <template v-for="p in path.slice(0, -1)" :key="p.slug"> / <router-link :to="pageRoute(space, p.slug)">{{ p.title }}</router-link></template>
    </div>
    <h1>{{ title }}</h1>
    <div class="filters">
      <input v-model="query" class="input" type="search" :aria-label="'筛选' + title"
        :placeholder="isDefinitions ? '搜名称、完整表名、别名、问法或场景' : '搜名称或内容'" />
      <template v-if="isDefinitions">
        <UiSelect v-model="gap" :options="gapOptions" aria-label="按写法筛选" width="150px" size="sm" />
        <button type="button" class="btn sm" :aria-pressed="pendingOnly" @click="pendingOnly = !pendingOnly">仅待确认 {{ pendingCount }}</button>
        <button type="button" class="btn sm" :aria-pressed="verifyOnly" @click="verifyOnly = !verifyOnly">表名待核实 {{ verifyCount }}</button>
      </template>
      <span class="small muted count" role="status">{{ matches.length }} / {{ records.length }} 篇</span>
    </div>

    <p v-if="!matches.length" class="muted">{{ records.length ? "没有符合条件的页面。" : "这个目录里暂时没有可读的页面。" }}</p>
    <VirtualList v-else :items="matches" :item-key="row => row.slug" :estimate="isDefinitions ? 144 : 110">
      <template #default="{ item: row }">
        <section class="entry">
          <h2>
            <router-link :to="pageRoute(space, row.slug)">{{ plainLine(row.title, Infinity) }}</router-link>
            <code v-if="row.table && normalize(plainLine(row.title, Infinity)) !== normalize(row.table)">{{ row.table }}</code>
          </h2>
          <RichText v-if="row.summary" class="summary" :text="row.summary" :space="space" :lines="3" />
          <div class="details small muted">
            <span v-if="row.group && row.group !== title">{{ row.group }}</span>
            <span v-if="status(row)">{{ status(row) }}</span>
            <template v-if="isDefinitions">
              <span v-if="row.layout?.fields">{{ row.layout.fields }} 个字段</span>
              <span v-if="row.layout?.uses">{{ row.layout.uses }} 种用途</span>
              <span v-if="row.layout?.questions">{{ row.layout.questions }} 条问法</span>
              <span v-if="row.layout === null">有需核对的标注</span>
              <span v-if="row.pending" class="warn-text">{{ row.pending }} 处待确认</span>
            </template>
            <span v-if="row.confirmed">{{ row.confirmed }} 确认</span>
            <span v-else-if="row.updatedAt">{{ relTime(row.updatedAt) }}更新</span>
          </div>
          <div v-if="row.nameIssues?.length || row.layout?.gaps.length" class="details small muted">
            <span v-if="row.nameIssues?.length" :class="{ 'warn-text': needsName(row) }">{{ row.nameIssues.map(i => issueLabels[i]).join(" · ") }}</span>
            <span v-if="row.layout?.gaps.length">{{ row.layout.gaps.map(g => definitionGaps[g]).join(" · ") }}</span>
          </div>
        </section>
      </template>
    </VirtualList>
  </article>
</template>

<style scoped>
.wiki-records { max-width: 760px; margin: 0 auto; overflow-wrap: anywhere; }
.crumbs { margin-bottom: 10px; }
h1 { font: 700 32px/1.35 var(--serif); letter-spacing: -.01em; }
.filters, .details, h2 { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 12px; }
.filters { align-items: center; margin: 18px 0 16px; gap: 8px; }
.input { min-width: 0; flex: 1 1 220px; }
.count { margin-left: auto; font-variant-numeric: tabular-nums; white-space: nowrap; }
.filters button[aria-pressed="true"] { color: var(--accent); border-color: var(--accent); }
.entry { position: relative; display: grid; grid-template-columns: minmax(0,1fr); gap: 6px; padding: 16px 0; border-top: 1px solid var(--line); }
h2 { font-size: 17px; font-weight: 600; }
h2 a { color: var(--ink); }
h2 a::after { content: ""; position: absolute; inset: 0; }
.entry:hover h2 a { color: var(--accent); }
code { color: var(--ink-2); font-size: 13px; font-weight: 400; }
.summary { color: var(--ink-2); font-size: 14px; line-height: 1.65; }
.summary :deep(a) { position: relative; }
@media (max-width: 860px) {
  h1 { font-size: 26px; }
  .input { flex-basis: 100%; }
}
</style>

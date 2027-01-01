<script setup lang="ts">
import { computed, ref } from "vue";
import { plainLine } from "../../../../lib/plain";
import { openCitation } from "../../../../store";
import RichText from "../../../../ui/RichText.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { available, maxWrites, type Preview } from "../../lib/planning";

const props = defineProps<{ plan: Preview; space: string; disabled: boolean }>();
const selected = defineModel<string[]>({ required: true });
const query = ref("");
const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  return q ? props.plan.pages.filter(p => [p.title, p.slug, p.question, p.sectionName, p.domain, p.who, ...(p.asks ?? [])]
    .some(s => s?.toLowerCase().includes(q)) || p.references?.some(r => r.path.toLowerCase().includes(q))) : props.plan.pages;
});
const eligible = computed(() => shown.value.filter(available));
function choose() {
  const next = new Set(selected.value);
  for (const p of eligible.value) {
    if (next.size >= maxWrites) break;
    next.add(p.slug);
  }
  selected.value = [...next];
}
</script>

<template>
  <div class="pages">
    <p v-if="plan.hidden" class="small warn-text">有 {{ plan.hidden }} 页的原件目前无法读取，已隐藏相关选题。核对材料范围后可重新规划。</p>
    <p v-if="!plan.pages.length && !plan.hidden" class="muted">这次没有需要单独写作的页面。</p>
    <template v-if="plan.pages.length">
      <div class="row wrap">
        <input v-model="query" type="search" aria-label="筛选计划页" class="input sm" placeholder="按标题、业务、栏目、路径或问法查找" />
        <button v-if="plan.canWrite" type="button" class="btn sm" :disabled="disabled || !eligible.length || selected.length >= maxWrites" @click="choose">
          {{ eligible.length + selected.length > maxWrites ? "选到 " + maxWrites + " 页" : "全选可写页" }}
        </button>
        <button v-if="selected.length" type="button" class="btn sm ghost" :disabled="disabled" @click="selected = []">清空选择</button>
      </div>
      <p v-if="!shown.length" class="small muted">没有匹配的页面。</p>
      <VirtualList v-else :items="shown" :item-key="p => p.slug" :estimate="118">
        <template #default="{item:p}">
          <article class="proposal">
            <div class="row wrap">
              <UiCheckbox v-model="selected" :value="p.slug" :aria-label="plainLine(p.title)"
                :disabled="disabled || !plan.canWrite || !available(p) || !selected.includes(p.slug) && selected.length >= maxWrites">
                <strong>{{ plainLine(p.title) }}</strong>
              </UiCheckbox>
              <span class="small muted">{{ p.scheduled ? "已安排" : p.existing ? "更新已有页" : "新写" }}</span>
              <button v-if="p.existing" type="button" class="btn ghost sm" @click="openCitation({ kind: 'page', space, slug: p.slug }, true)">看原页</button>
            </div>
            <div class="info">
              <RichText :space="space" :text="p.question" />
              <p class="small muted">{{ [p.domain, p.sectionName, p.slug].filter(Boolean).join(" · ") }}</p>
              <RichText v-if="p.reason" :space="space" class="small warn-text" :text="p.reason" />
              <details v-if="p.who || p.outline || p.asks?.length || p.references?.length" class="small">
                <summary>适用用户和写法{{ p.references?.length ? ` · ${p.references.length} 处原文` : "" }}</summary>
                <p v-if="p.who"><RichText :space="space" :text="p.who" /></p>
                <p v-if="p.outline"><RichText :space="space" :text="p.outline" breaks /></p>
                <p v-if="p.asks?.length"><RichText :space="space" :text="p.asks.join('、')" /></p>
                <button v-for="ref in p.references" :key="[ref.id, ref.from, ref.to].join(':')" type="button" class="original"
                  @click="openCitation({ kind: 'source', id: ref.id, from: ref.from, to: ref.to }, true)">
                  {{ ref.path }}<template v-if="ref.from"> · 第 {{ ref.from }}{{ ref.to && ref.to !== ref.from ? `–${ref.to}` : "" }} 行</template>
                </button>
              </details>
            </div>
          </article>
        </template>
      </VirtualList>
    </template>
  </div>
</template>

<style scoped>
.original { display: block; max-width: 100%; text-align: left; overflow-wrap: anywhere; white-space: normal; color: var(--accent); padding: 5px 0; }
.pages, .info { display: grid; gap: 6px; grid-template-columns: minmax(0,1fr); }
.input { flex: 1 1 230px; min-width: 0; }
.proposal { padding: 12px 0; border-bottom: 1px solid var(--line); }
.info { margin: 4px 0 0 25px; color: var(--ink-2); }
p { margin: 0; }
summary { cursor: pointer; color: var(--muted); }
details p { margin-top: 6px; }
</style>

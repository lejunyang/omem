<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import { openCitation } from "../../../store";
import { countByKind, kindText, rewrittenAs, staysAs, type Listed } from "../lib/erasure";

/**
 * 看影响页的一块：标题、按种类数一数、一行一条能取消勾选。取消了的那一行下面写会留下什么。多了先列几条，展开后用
 * VirtualList。`off` 是取消勾选的那些；材料、记忆和页面在引用抽屉里打开，不离开这一页。
 */
const props = defineProps<{ block: "targets" | "only" | "shared"; title: string; hint: string; rows: Listed[]; off: ReadonlySet<string>; loading?: boolean; disabled?: boolean; empty?: string }>();
const emit = defineEmits<{ toggle: [keys: string[], on: boolean] }>();
const FEW = 6;
const all = ref(false);
const shown = computed(() => (all.value || props.rows.length <= FEW + 2 ? props.rows : props.rows.slice(0, FEW)));
/** 还有别的依据的，之后会怎样：一种说一句。 */
const becomes = computed(() => (props.block === "shared" ? [...new Set(props.rows.map((r) => r.kind))].map((k) => `${kindText(k)}：${rewrittenAs(k)}。`) : []));
/** 一个事项和它的时间线、下一步一起勾、一起留。 */
const withIt = (r: Listed) => (r.kind === "item" ? props.rows.filter((x) => x.link === r.link).map((x) => x.key) : [r.key]);
const kept = computed(() => props.rows.filter((r) => props.off.has(r.key)).length);
/** 时间线、下一步这类没有自己的页面，标题就是那句话。 */
function open(r: Listed, e: MouseEvent) {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  if (r.kind === "source") openCitation({ kind: "source", id: r.id }, true);
  else if (r.kind === "memory") openCitation({ kind: "memory", id: r.id }, true);
  else if (r.kind === "page") openCitation({ kind: "page", space: r.spaceId!, slug: r.id.slice(r.id.indexOf("/") + 1) }, true);
  else return;
  e.preventDefault();
}
</script>

<template>
  <section class="card block" :aria-busy="loading">
    <header>
      <div class="grow">
        <h2>{{ title }}<span v-if="!loading" class="n">{{ rows.length }}</span></h2>
        <p v-if="loading || rows.length" class="small muted">{{ hint }}<template v-if="!loading && block !== 'targets'">：{{ countByKind(rows) }}</template></p>
        <p v-else class="small muted">{{ empty }}</p>
        <template v-if="!loading"><p v-for="x in becomes" :key="x" class="small muted">{{ x }}</p></template>
      </div>
      <button v-if="!loading && rows.length > 1" type="button" class="btn ghost sm" :disabled="disabled" @click="emit('toggle', rows.map((r) => r.key), kept > 0)">{{ kept ? "全部勾上" : "全不选" }}</button>
    </header>
    <Skeleton v-if="loading" class="pad" :rows="3" />
    <VirtualList v-else-if="rows.length" :items="shown" :item-key="(r) => r.key" :estimate="58">
      <template #default="{ item: r }">
        <div class="line" :class="{ off: off.has(r.key) }">
          <UiCheckbox :model-value="!off.has(r.key)" :disabled="disabled" :aria-label="`${kindText(r.kind)}：${r.title}`" @change="(on) => emit('toggle', withIt(r), on)" />
          <div class="what">
            <a v-if="r.link" class="clamp2" :href="r.link" target="_blank" rel="noopener" :title="r.title" @click="open(r, $event)">{{ r.title }}</a>
            <span v-else class="clamp2" :title="r.title">{{ r.title }}</span>
            <span class="small muted meta"><span>{{ kindText(r.kind) }}</span><span v-if="r.lines">其中 {{ r.lines }} 条</span><span v-if="r.space">{{ r.space }}</span></span>
            <span v-if="off.has(r.key)" class="small stays">{{ staysAs(block, r.kind) }}</span>
          </div>
        </div>
      </template>
    </VirtualList>
    <button v-if="!loading && shown.length < rows.length" type="button" class="more small" @click="all = true"><Icon name="down" :size="14" />再列出 {{ rows.length - shown.length }} 条</button>
  </section>
</template>

<style scoped>
.block { min-width: 0; overflow: hidden; }
header { display: flex; align-items: flex-start; gap: 12px; padding: 14px 18px 12px; }
.grow { flex: 1; min-width: 0; display: grid; gap: 2px; }
h2 { margin: 0; font-size: 15px; font-weight: 650; }
.n { margin-left: 6px; color: var(--muted); font-weight: 500; font-variant-numeric: tabular-nums; }
header p { margin: 0; }
.pad { padding: 4px 18px 16px; }
.line { display: flex; align-items: flex-start; gap: 10px; padding: 9px 18px; border-top: 1px solid var(--line); }
.line > :first-child { padding-top: 2px; }
.what { flex: 1; display: grid; gap: 2px; min-width: 0; font-size: 14px; overflow-wrap: anywhere; }
.what > a { color: var(--ink); }
.what > a:hover { color: var(--accent); }
.off .what > :first-child { color: var(--muted); }
.meta { display: flex; flex-wrap: wrap; }
.meta > span + span::before { content: "·"; margin: 0 5px; }
.stays { color: var(--warn); }
.more { display: flex; align-items: center; justify-content: center; gap: 4px; width: 100%; padding: 9px; border: 0; border-top: 1px solid var(--line); background: none; color: var(--accent); cursor: pointer; }
.more:hover { background: var(--hover); }
@media (max-width: 720px) {
  header { padding: 12px 14px 8px; }
  .line { padding: 9px 14px; }
  .pad { padding: 4px 14px 14px; }
}
</style>

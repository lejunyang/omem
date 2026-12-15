<script setup lang="ts">
import { computed, ref } from "vue";
import Skeleton from "../../../ui/Skeleton.vue";
import HelpText from "../../../ui/HelpText.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import MetricRow from "../../../ui/charts/MetricRow.vue";
import RankBars from "../../../ui/charts/RankBars.vue";
import BarChart from "../../../ui/charts/BarChart.vue";
import TrendChart from "../../../ui/charts/TrendChart.vue";
import { layoutSection, sectionNotes, trimmed, type LayoutOptions } from "../lib/report-layout";
import type { Block } from "../lib/report-loader";
import type { SectionInfo } from "../../../../../src/loops/insights/types";

/**
 * One section of omem's own report: its title and one line on what it counts, its own filters at the
 * right of the title (they change only this section), then whatever state it is in — waiting to be
 * counted, being counted, failed (with its own retry), empty, or its numbers: the main chart or two
 * and a few figures, the rest behind “展开这一节”, the definitions behind “怎么数的”. A section a
 * library seldom uses (`optional`) is one line while it has nothing. Extra content (the search funnel)
 * goes in the default slot.
 */
const props = defineProps<{ info: SectionInfo; block: Block; layout: LayoutOptions; values: Record<string, string>; funnel?: boolean }>();
const emit = defineEmits<{ param: [key: string, value: string]; retry: [] }>();

const section = computed(() => props.block.section ? trimmed(props.block.section, !!props.funnel) : undefined);
// A section with its own filters shows what they change (the split they choose) before it is opened.
const laid = computed(() => section.value ? layoutSection(section.value, { ...props.layout, room: props.info.filters?.length ? 4 : 2 }) : undefined);
const notes = computed(() => section.value ? sectionNotes(section.value) : []);
const opened = ref(false);
/** Nothing to show: an empty section without the funnel below it. */
const blank = computed(() => !!section.value?.empty && !props.funnel);
const compact = computed(() => props.info.optional && props.block.status === "done" && blank.value);
const valueOf = (key: string) => props.values[key] ?? props.info.filters?.find(f => f.key === key)?.choices[0]?.value ?? "";
</script>

<template>
  <section :id="`s-${info.id}`" class="sec" :class="{ compact }" :data-block="info.id" :aria-labelledby="`h-${info.id}`" :aria-busy="block.status === 'loading' || block.status === 'idle'">
    <div class="sec-head">
      <div class="sec-title">
        <h3 :id="`h-${info.id}`">{{ info.title }}</h3>
        <HelpText v-if="!compact">{{ info.description }}</HelpText>
      </div>
      <div v-if="info.filters?.length && !info.off && !compact" class="sec-filters">
        <template v-for="f in info.filters" :key="f.key">
          <UiSegmented v-if="f.kind === 'segmented'" :model-value="valueOf(f.key)" :options="f.choices" size="sm" :aria-label="`${info.title}：${f.label}`" @update:model-value="emit('param', f.key, $event)" />
          <UiSelect v-else :model-value="valueOf(f.key)" :options="f.choices.map(c => ({ value: c.value, label: `${f.label}：${c.label}`, hint: c.hint }))" size="sm" width="180px" :aria-label="`${info.title}：${f.label}`" @update:model-value="emit('param', f.key, $event)" />
        </template>
      </div>
    </div>

    <p v-if="info.off" class="muted small">{{ info.off }}</p>
    <div v-else-if="block.status === 'idle' || block.status === 'loading'" class="waiting"><Skeleton :rows="4" /></div>
    <p v-else-if="block.status === 'error'" role="alert" class="err">这一块没算出来<template v-if="block.error">：{{ block.error }}</template> <button type="button" class="btn sm" @click="emit('retry')">重试</button></p>
    <p v-else-if="compact" class="muted small">{{ section?.empty }}</p>
    <template v-else-if="section && laid">
      <p v-if="blank" class="muted small">{{ section.empty }}</p>
      <template v-else>
        <MetricRow v-if="laid.figs.length" :items="opened ? laid.figs : laid.leadFigs" even />
        <div v-if="laid.blocks.length" class="blocks">
          <div v-for="b in opened ? laid.blocks : laid.leadBlocks" :key="b.key" class="block" :class="{ wide: b.wide }">
            <RankBars v-if="b.kind === 'rows'" v-bind="b.spec" :table="false" />
            <BarChart v-else-if="b.kind === 'bars'" v-bind="b.spec" />
            <TrendChart v-else v-bind="b.spec" />
          </div>
        </div>
      </template>
      <slot />
      <div class="sec-foot">
        <button v-if="laid.hidden > 0 || opened" type="button" class="linkish" :aria-expanded="opened" @click="opened = !opened">
          {{ opened ? "收起" : `展开这一节 · 还有 ${laid.hidden} 项` }}
        </button>
        <details v-if="notes.length" class="how">
          <summary>怎么数的</summary>
          <ul><li v-for="n in notes" :key="n">{{ n }}</li></ul>
        </details>
      </div>
    </template>
  </section>
</template>

<style scoped>
.sec { display: flex; flex-direction: column; gap: 16px; min-width: 0; scroll-margin-top: 16px; }
.sec.compact { gap: 4px; }
.sec-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; min-width: 0; }
.sec-title { display: grid; gap: 4px; flex: 1 1 320px; max-width: 56em; min-width: 0; }
.sec-title h3 { margin: 0; font-size: 15px; font-weight: 650; }
.sec.compact .sec-title h3 { font-size: 14px; font-weight: 600; color: var(--ink-2); }
.sec-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sec > p { margin: 0; }
/* About the height a counted section takes, so the page does not jump as the ones above come in. */
.waiting { min-height: 260px; }
.err { color: var(--danger); font-size: 13px; }
.blocks { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; align-items: stretch; }
.block { min-width: 0; }
.block.wide { grid-column: 1 / -1; }
.sec-foot { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 24px; }
.sec-foot:empty { display: none; }
.linkish { font: inherit; font-size: 13px; color: var(--accent); background: none; border: 0; padding: 0; cursor: pointer; }
.linkish:hover { text-decoration: underline; text-underline-offset: 3px; }
.linkish:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 2px; }
.how { font-size: 12px; color: var(--muted); }
.how summary { cursor: pointer; width: fit-content; }
.how ul { margin: 8px 0 0; padding-left: 1.3em; }
.how li { margin: 4px 0; max-width: 56em; line-height: 1.6; overflow-wrap: anywhere; }

@media (max-width: 860px) {
  .sec { scroll-margin-top: 104px; }
}
@media (max-width: 760px) {
  .blocks { grid-template-columns: minmax(0, 1fr); gap: 24px; }
}
</style>

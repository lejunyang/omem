<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import VirtualList from "../../../ui/VirtualList.vue";
import Icon from "../../../ui/Icon.vue";
import TrackingCard from "./TrackingCard.vue";
import { lanes, type Column, type Row } from "../lib/overview";

/** 按团队分的列看：宽屏一列一栏，窄屏是能折叠的一段段，先展开第一个有单子的。 */
/** `all` 是没筛之前的全部列：“也在”要叫得出筛掉的那几列的名字。 */
const props = defineProps<{ space: string; columns: Column[]; all: Column[]; rows: Row[]; now: number }>();
const board = computed(() => lanes(props.columns, props.rows));
const media = window.matchMedia("(max-width: 760px)"), narrow = ref(media.matches);
const onMedia = () => { narrow.value = media.matches; };
media.addEventListener("change", onMedia);
onBeforeUnmount(() => media.removeEventListener("change", onMedia));
const toggled = ref<Record<string, boolean>>({});
const first = computed(() => board.value.find(l => l.rows.length)?.key);
const open = (key: string) => !narrow.value || (toggled.value[key] ?? key === first.value);
</script>

<template>
  <div class="lanes">
    <section v-for="l in board" :key="l.key" class="lane" :class="{ bare: !l.rows.length, solo: board.length === 1 && !!l.rows[0]?.request && l.rows.length < 30 }">
      <h2 class="head">
        <button v-if="narrow" type="button" :aria-expanded="open(l.key)" @click="toggled[l.key] = !open(l.key)"><Icon name="right" :size="13" class="chev" :class="{ open: open(l.key) }" />{{ l.name }}<span class="n">{{ l.rows.length }}</span></button>
        <template v-else>{{ l.name }}<span class="n">{{ l.rows.length }}</span></template>
      </h2>
      <template v-if="open(l.key)">
        <VirtualList v-if="l.rows.length >= 30" :items="l.rows" :item-key="r => r.item.id" :estimate="168" class="large">
          <template #default="{ item: r }">
            <TrackingCard :row="r" :space="space" :column="l.key" :columns="all" :now="now" />
          </template>
        </VirtualList>
        <TrackingCard v-else v-for="r in l.rows" :key="r.item.id" :row="r" :space="space" :column="l.key" :columns="all" :now="now" />
        <span v-if="!l.rows.length" class="none">没有</span>
      </template>
    </section>
  </div>
</template>

<style scoped>
.lanes { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(200px, 1fr); gap: 14px; align-items: start; overflow-x: auto; padding-bottom: 8px; }
.lane { display: grid; gap: 8px; min-width: 0; }
.large :deep(.v-row) { padding-bottom: 8px; }
@media (min-width: 761px) {
  .lane.solo { grid-template-columns: repeat(auto-fill, minmax(min(290px,100%), 1fr)); gap: 12px; }
  .lane.solo .head { grid-column: 1 / -1; }
}
.head { padding-top: 7px; border-top: 3px solid var(--line-strong); font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.lane.bare .head { border-top-color: var(--line); color: var(--muted); font-weight: 400; }
.n { margin-left: 6px; font-size: 12px; font-weight: 400; color: var(--muted); font-variant-numeric: tabular-nums; }
.none { font-size: 12.5px; color: var(--muted); }
@media (max-width: 760px) {
  .lanes { grid-auto-flow: row; grid-template-columns: minmax(0, 1fr); gap: 4px; overflow: visible; }
  .head { padding: 0; border-top-width: 1px; border-top-color: var(--line); }
  .head button { display: flex; align-items: center; gap: 6px; width: 100%; padding: 11px 2px; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .chev { transition: transform 0.15s ease; color: var(--muted); }
  .chev.open { transform: rotate(90deg); }
}
</style>

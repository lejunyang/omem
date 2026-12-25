<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { get } from "../../../api";
import { fmtTime, relTime } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { erasureTitle, stageOf, type Erasure } from "../lib/erasure";

/** 他删过的，新的在前：现在到哪一步、还能反悔多久。点开是回执（ErasureSheet.vue）。 */
const emit = defineEmits<{ open: [id: string] }>();
const SIZE = 30;
const items = ref<Erasure[] | null>(null), total = ref(0), failed = ref(""), more = ref(false), now = ref(Date.now());
async function load(next = false) {
  more.value = next;
  try {
    const page = await get<{ items: Erasure[]; total: number }>(`/api/erasures?limit=${next ? SIZE : Math.max(SIZE, items.value?.length ?? 0)}&offset=${next ? items.value!.length : 0}`);
    items.value = next ? [...items.value!, ...page.items] : page.items;
    [total.value, failed.value, now.value] = [page.total, "", Date.now()];
  } catch (e) {
    failed.value = (e as Error).message;
  }
  more.value = false;
}
defineExpose({ reload: () => load() });
/** 倒计时到分钟；到点了、还在清的再问一次服务端。 */
const tick = setInterval(() => {
  now.value = Date.now();
  if (items.value?.some((e) => e.status === "hidden" && (e.sweeping || Date.parse(e.eraseAt) <= now.value))) void load();
}, 20_000);
onMounted(() => load());
onBeforeUnmount(() => clearInterval(tick));
</script>

<template>
  <div class="stack">
    <section class="card">
      <Skeleton v-if="!items && !failed" class="pad" :rows="4" />
      <div v-else-if="!items" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
      <p v-else-if="!items.length" class="pad small muted none">你还没有删过东西。在“已采集的内容”里、材料页上、聊天里和搜索结果里都能选了删，删之前先看会影响什么。</p>
      <button v-for="e in items ?? []" :key="e.id" type="button" class="one" aria-haspopup="dialog" @click="emit('open', e.id)">
        <span class="what">
          <span class="clamp2" :title="erasureTitle(e)">{{ erasureTitle(e) }}</span>
          <span class="small stage" :class="stageOf(e, now).tone">{{ stageOf(e, now).text }}</span>
        </span>
        <span class="small muted when" :title="fmtTime(e.hiddenAt)">{{ relTime(e.hiddenAt) }}</span>
        <Icon name="right" :size="14" />
      </button>
    </section>
    <div v-if="items && items.length < total" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(true)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
  </div>
</template>

<style scoped>
.none { margin: 0; }
.pad { padding: 14px 18px; }
.one { display: flex; align-items: center; gap: 12px; width: 100%; padding: 11px 18px; border: 0; background: none; color: var(--muted); text-align: left; font: inherit; cursor: pointer; }
.one:hover { background: var(--hover); }
.one + .one { border-top: 1px solid var(--line); }
.what { flex: 1; display: grid; gap: 2px; min-width: 0; font-size: 14px; color: var(--ink); overflow-wrap: anywhere; }
.stage { color: var(--muted); }
.stage.accent { color: var(--accent); }
.stage.warn { color: var(--warn); }
.stage.ok { color: var(--ok); }
.when { flex: none; }
.more { justify-content: center; }
@media (max-width: 720px) { .one { padding: 11px 14px; } }
</style>

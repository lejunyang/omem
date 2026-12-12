<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import RichText from "../../../ui/RichText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { FINDING_KIND_LABEL, findingTone, peopleLine, withRefs, type Finding } from "../lib/findings";
import { loadFindings, retract } from "../lib/findings-api";
import { readableIds } from "../../work/lib/work";
import { capAnywhere, hasCap } from "../../../lib/caps";
import { fmtTime, toast } from "../../../store";

/**
 * 整理结果 of a chat or an item (docs/v2/context/source-findings.md), newest first: what a few lines said, of
 * what kind, about which topic and item, who was in it, with the lines cited right after the sentence.
 * “有误” marks one wrong (it leaves the list); “更早的” pages back by time. The server leaves out the
 * ones that cite something this person may not see.
 */
const props = withDefaults(defineProps<{
  chat?: string; item?: string; source?: string;
  /** How many at first and per “更早的”. */
  limit?: number;
  /** The item whose page this is: its own link is left out. */
  hideItem?: string;
  /** Said when there is none. */
  empty?: string;
}>(), { limit: 10, empty: "整理还没有记下这里的事。" });
const emit = defineEmits<{ count: [n: number] }>();

const list = ref<Finding[]>([]);
const loading = ref(true);
const more = ref(false);
const loadingMore = ref(false);
const failed = ref("");
let seq = 0;
const query = computed(() => ({ chat: props.chat, item: props.item, source: props.source }));

async function load() {
  const n = ++seq;
  loading.value = true;
  failed.value = "";
  list.value = [];
  more.value = false;
  try {
    // One more than shown: whether there is an older page.
    const r = await loadFindings(query.value, { limit: props.limit + 1 });
    if (n !== seq) return;
    list.value = r.slice(0, props.limit);
    more.value = r.length > props.limit;
    emit("count", list.value.length);
  } catch (e) {
    if (n === seq) failed.value = (e as Error).message;
  } finally {
    if (n === seq) loading.value = false;
  }
}
/**
 * The page before the last one shown. `before` is exclusive and several can share a millisecond (one
 * batch is written at once), so it asks from a millisecond later and drops the ones already listed.
 */
async function loadMore() {
  const last = list.value[list.value.length - 1];
  if (!last || loadingMore.value) return;
  const n = seq;
  loadingMore.value = true;
  try {
    const before = new Date(new Date(last.createdAt).getTime() + 1).toISOString();
    const have = new Set(list.value.map((f) => f.id));
    // The ones already shown that come back again: those of the last one's millisecond.
    const again = list.value.filter((f) => f.createdAt === last.createdAt).length;
    const r = (await loadFindings(query.value, { limit: Math.min(200, props.limit + again + 1), before })).filter((f) => !have.has(f.id));
    if (n !== seq) return;
    list.value.push(...r.slice(0, props.limit));
    more.value = r.length > props.limit;
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    if (n === seq) loadingMore.value = false;
  }
}
watch(query, load, { immediate: true, deep: true });
onBeforeUnmount(() => void ++seq);

/** Who may mark one wrong: one who may write somewhere (the server checks the space of its source). */
const canMark = computed(() => capAnywhere("memory.write"));
const busy = ref<string | null>(null);
async function wrong(f: Finding) {
  busy.value = f.id;
  try {
    if (await retract("finding", f.id, f.summary)) list.value = list.value.filter((x) => x.id !== f.id);
  } finally {
    busy.value = null;
  }
}
/** Items open on their work page for the one who has it, the items page otherwise. */
const itemLink = (id: string) => (hasCap("work.view") ? `/work/${id}` : `/items/${id}`);
</script>

<template>
  <div class="findings">
    <Skeleton v-if="loading" variant="lines" :rows="3" />
    <p v-else-if="failed && !list.length" class="muted small">整理结果没取到：{{ failed }}</p>
    <p v-else-if="!list.length" class="muted small">{{ empty }}</p>
    <ol v-else class="list-f">
      <li v-for="f in list" :key="f.id" class="f" :class="findingTone(f.kind)">
        <span class="dot" aria-hidden="true" />
        <div class="fb">
          <RichText tag="p" class="sum" :text="withRefs(readableIds(f.summary), f.refs)" :holder="`sf:${f.id}`" />
          <p class="meta small">
            <span class="tag">{{ FINDING_KIND_LABEL[f.kind] ?? f.kind }}</span>
            <span>{{ fmtTime(f.createdAt) }}</span>
            <span v-if="f.topic" class="topic">{{ f.topic }}</span>
            <router-link v-if="f.itemId && f.itemId !== hideItem" :to="itemLink(f.itemId)" class="item">事项：{{ f.itemTitle ?? "（无标题）" }}</router-link>
            <span v-if="f.people.length" class="people">{{ peopleLine(f.people) }}</span>
          </p>
        </div>
        <button v-if="canMark && f.canRetract !== false" type="button" class="lnk small wrong" :disabled="busy === f.id" :aria-label="`这条整理有误：${f.summary}`" @click="wrong(f)">有误</button>
      </li>
    </ol>
    <button v-if="!loading && more" type="button" class="lnk small older" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? "加载中…" : "更早的整理结果" }}</button>
  </div>
</template>

<style scoped>
.findings { display: grid; gap: 6px; min-width: 0; }
.findings > p { margin: 0; }
.list-f { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
.f { display: flex; gap: 8px; align-items: flex-start; padding: 6px 0; min-width: 0; border-top: 1px solid var(--line); }
.f:first-child { border-top: 0; }
.dot { width: 9px; height: 9px; border-radius: 50%; border: 2px solid var(--muted); flex: none; margin-top: 7px; }
.warn .dot { border-color: var(--warn); }
.accent .dot { border-color: var(--accent); }
.ok .dot { border-color: var(--ok); }
.fb { flex: 1; min-width: 0; display: grid; gap: 2px; }
.sum { margin: 0; font-size: 14px; line-height: 1.6; color: var(--ink); overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; gap: 0 10px; margin: 0; color: var(--muted); }
.meta > * { min-width: 0; overflow-wrap: anywhere; }
.tag { font-weight: 600; letter-spacing: 0.04em; }
.warn .tag { color: var(--warn); }
.accent .tag { color: var(--accent); }
.ok .tag { color: var(--ok); }
.item { color: var(--ink-2); }
.wrong { flex: none; color: var(--muted); margin-top: 3px; }
.wrong:hover { color: var(--danger); }
.older { justify-self: start; }
</style>

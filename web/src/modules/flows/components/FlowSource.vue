<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get } from "../../../api";
import { compactDiff, diffLines } from "../../../lib/diff";

/** 从通用流程复制来的：模板后来改过没有、改了什么。只给看，不合。 */
type Source = { flow: string; name: string; before: string | null; after: string | null; changed: boolean };
const props = defineProps<{ id: string }>();
const source = ref<Source | null>(null), open = ref(false), error = ref("");
let seq = 0;
watch(() => props.id, async (id) => {
  const n = ++seq;
  source.value = null; open.value = false; error.value = "";
  try { const r = await get<{ source: Source | null }>(`/api/flows/${encodeURIComponent(id)}/source`); if (n === seq) source.value = r.source; }
  catch (e) { if (n === seq) error.value = (e as Error).message; }
}, { immediate: true });
const lines = computed(() => source.value?.changed ? compactDiff(diffLines(source.value.before!.trimEnd(), source.value.after!.trimEnd())) : []);
const words = computed(() => {
  const s = source.value!;
  return s.after === null ? "现在没有那份了。" : s.before === null ? "看不到复制那时的样子，没法对比。" : s.changed ? "它后来改过。" : "它后来没有改过。";
});
</script>

<template>
  <p v-if="error" class="err small" role="alert">没查到它从哪份流程复制来：{{ error }}</p>
  <section v-else-if="source" class="source">
    <p class="small">从通用流程「{{ source.name }}」复制来的，{{ words }}<button v-if="source.changed" type="button" class="link" :aria-expanded="open" @click="open = !open">{{ open ? "收起" : "看改了什么" }}</button></p>
    <div v-if="open" class="diff" role="region" aria-label="通用流程后来的改动">
      <div v-for="(l, i) in lines" :key="i" :class="{ add: l.op === '+', del: l.op === '-', gap: l.op === '…' }">{{ l.op === "…" ? "…" : `${l.op === "=" ? " " : l.op} ${l.text}` }}</div>
    </div>
    <p v-if="open" class="muted small">要跟上的，自己改到这一份里，或者让助理照着改。</p>
  </section>
</template>

<style scoped>
.source { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.source p { margin: 0; line-height: 1.6; }
.link { margin-left: 6px; padding: 0; border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; }
.diff { max-height: 320px; overflow: auto; padding: 8px 0; border: 1px solid var(--line); border-radius: var(--radius); font-family: var(--mono); font-size: 12px; line-height: 1.6; }
.diff > div { padding: 0 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.add { background: var(--ok-soft); }
.del { background: var(--danger-soft); }
.gap { color: var(--muted); }
.err { color: var(--danger); margin: 0; }
</style>

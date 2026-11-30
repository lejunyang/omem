<script setup lang="ts">
import { ref, watch } from "vue";
import { get, post } from "../api";
import { toast } from "../store";
import Icon from "./Icon.vue";

/**
 * 收进评测集 on a finished question-answering run (src/evals/cases.ts): one click freezes the
 * evidence the answer cited and what its outside lookups returned. The reference answer and rubric
 * are added later on the evaluation-set page; a run already collected links there instead.
 */
const props = defineProps<{ runId: string }>();
const collected = ref<string | null>(null);
const known = ref(false);
const busy = ref(false);
let seq = 0;

watch(
  () => props.runId,
  async (id) => {
    const mine = ++seq;
    known.value = false;
    collected.value = null;
    try {
      const r = await get<{ cases: { id: string }[] }>(`/api/evals/cases?run=${encodeURIComponent(id)}`);
      if (mine !== seq) return;
      collected.value = r.cases[0]?.id ?? null;
      known.value = true;
    } catch {
      // Not the owner, or an older server: no button.
    }
  },
  { immediate: true },
);

type Collected = { id: string; missing: string[]; materials: { sources: number; memories: number; pages: number; calls: { outside: number; commands: number } } };
async function collect() {
  busy.value = true;
  const mine = seq;
  try {
    const c = await post<Collected>("/api/evals/cases", { runId: props.runId });
    if (mine !== seq) return;
    collected.value = c.id;
    const m = c.materials;
    const kept = [m.sources ? `${m.sources} 份原件` : "", m.memories ? `${m.memories} 条记忆` : "", m.pages ? `${m.pages} 个页面` : "", m.calls.outside + m.calls.commands ? `${m.calls.outside + m.calls.commands} 次外部查询的返回` : ""].filter(Boolean).join("、");
    toast(`已收进评测集${kept ? `，冻结了${kept}` : ""}${c.missing.length ? `。材料不全：${c.missing[0]}` : "。参考答案可以在评测集里补"}`, c.missing.length ? "info" : "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <RouterLink v-if="known && collected" class="btn ghost sm" :to="{ path: '/evolution', query: { tab: 'evals', case: collected } }" title="这次问答已经是评测集里的一道题"><Icon name="check" :size="13" />已在评测集</RouterLink>
  <button v-else-if="known" type="button" class="btn sm" :disabled="busy" title="把这次问答固定成一道评测题：留下问题、当时引用的证据和外部查询的返回" @click="collect"><Icon name="plus" :size="13" />{{ busy ? "正在冻结材料…" : "收进评测集" }}</button>
</template>

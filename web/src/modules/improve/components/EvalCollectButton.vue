<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../api";
import EvalCollectDialog from "./EvalCollectDialog.vue";
import Icon from "../../../ui/Icon.vue";

/**
 * 收进评测集 on a finished question-answering run (src/loops/improve/evals/cases.ts). The dialog lists the rounds of
 * the conversation segment around the run (the whole segment by default, or one round, or a start and
 * an end) and freezes the evidence the answers cited and what their outside lookups returned. A run
 * already in a case says so; the dialog links to that case and can still collect another range.
 */
const props = defineProps<{ runId: string }>();
const existing = ref<{ id: string; title: string; turnCount?: number }[]>([]);
const known = ref(false);
const open = ref(false);
let seq = 0;

async function look(id: string) {
  const mine = ++seq;
  try {
    const r = await get<{ cases: { id: string; title: string; turnCount?: number }[] }>(`/api/evals/cases?run=${encodeURIComponent(id)}`);
    if (mine !== seq) return;
    existing.value = r.cases.map((c) => ({ id: c.id, title: c.title, turnCount: c.turnCount }));
    known.value = true;
  } catch {
    // Not the owner, or the list cannot be read: no button.
  }
}
watch(
  () => props.runId,
  (id) => {
    known.value = false;
    existing.value = [];
    open.value = false;
    void look(id);
  },
  { immediate: true },
);
function collected() {
  open.value = false;
  void look(props.runId);
}
</script>

<template>
  <template v-if="known">
    <button v-if="existing.length" type="button" class="btn ghost sm" title="这次问答已经在评测集里：点开可以去那道题，或换个范围再收一道" @click="open = true"><Icon name="check" :size="13" />已在评测集</button>
    <button v-else type="button" class="btn sm" title="把这段问答固定成一道评测题：留下每轮的问题、当时引用的证据和外部查询的返回" @click="open = true"><Icon name="plus" :size="13" />收进评测集</button>
    <EvalCollectDialog v-if="open" :run-id="runId" :existing="existing" @close="open = false" @collected="collected" />
  </template>
</template>

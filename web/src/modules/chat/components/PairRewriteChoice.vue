<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { post } from "../../../api";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import { loadPairDisplay, pairDisplay, type PairVersion } from "../lib/pairing";

/**
 * Under the second version of an answer Pair 改稿 had rewritten (docs/v2/loops/pairing.md): which of the two reads
 * better. The choice can change; the conversation goes on from the chosen one. Only whoever asked can choose.
 */
const props = defineProps<{ checkId: string; preferred?: PairVersion; disabled?: boolean }>();
onMounted(() => void loadPairDisplay());
const chosen = ref(props.preferred), saving = ref(false);
watch(() => props.preferred, (v) => (chosen.value = v));
async function choose(v: PairVersion) {
  if (v === chosen.value) return;
  const before = chosen.value;
  chosen.value = v;
  saving.value = true;
  try {
    await post(`/api/pairing/rewrites/${props.checkId}/preferred`, { preferred: v });
  } catch (e) {
    chosen.value = before;
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="choice" role="group" aria-label="两版哪一版更好">
    <button v-for="v in (['revised', 'original'] as const)" :key="v" type="button" class="btn sm" :aria-pressed="chosen === v" :disabled="disabled || saving" @click="choose(v)">
      <Icon v-if="chosen === v" name="check" :size="13" />{{ pairDisplay.labels.rewriteChoices[v] }}
    </button>
    <span v-if="chosen" class="muted small">接着聊会以{{ chosen === "revised" ? "新版" : "原来的" }}为准，可以改选</span>
  </div>
</template>

<style scoped>
.choice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.btn[aria-pressed="true"],
.btn[aria-pressed="true"]:hover:not(:disabled) {
  border-color: var(--ink);
  background: var(--ink);
  color: var(--bg);
}
</style>

<script setup lang="ts">
import { ref } from "vue";
import RichText from "../../../ui/RichText.vue";
import { withRefs, type ProfileFact } from "../lib/findings";
import { retract } from "../lib/findings-api";
import { readableIds } from "../../work/lib/work";

/**
 * One fact of a chat's or a person's profile: the sentence with the lines it rests on right after it,
 * and “有误” (marks it wrong; the parent drops it on `gone`). `label` goes before the sentence
 * (“谁在推”, a topic's name) when the fact needs one.
 */
const props = defineProps<{ fact: Omit<ProfileFact, "by">; label?: string; canMark?: boolean }>();
const emit = defineEmits<{ gone: [id: string] }>();
const busy = ref(false);
async function wrong() {
  busy.value = true;
  try {
    if (await retract("fact", props.fact.id, props.fact.text)) emit("gone", props.fact.id);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="fact" :class="{ stale: fact.stale }">
    <p class="ft"><span v-if="label" class="fl">{{ label }}</span><RichText :text="withRefs(readableIds(fact.text), fact.refs)" :holder="`pf:${fact.id}`" /></p>
    <button v-if="canMark" type="button" class="lnk small wrong" :disabled="busy" :aria-label="`这条画像有误：${fact.text}`" @click="wrong">有误</button>
  </div>
</template>

<style scoped>
.fact { display: flex; gap: 8px; align-items: flex-start; min-width: 0; }
.ft { flex: 1; min-width: 0; margin: 0; font-size: 14px; line-height: 1.6; color: var(--ink); overflow-wrap: anywhere; }
.stale .ft { color: var(--ink-2); }
.fl { color: var(--muted); font-size: 12.5px; margin-right: 6px; }
.wrong { flex: none; color: var(--muted); margin-top: 3px; }
.wrong:hover { color: var(--danger); }
</style>

<script setup lang="ts">
import { computed } from "vue";
import { citeMarkTitle, type CiteCounts } from "../lib/cite-marks";

/**
 * A small mark on a material in a list (a memory, a design, a review finding) whose citations' originals
 * changed or are gone since it was written (docs/v2/cite-anchors.md §5). Its tooltip says how many; a
 * click (`open`) shows the material with its citations, each opening with what changed.
 */
/** `still`: inside a link (a list row), a plain mark with its tooltip, not a button. */
const props = defineProps<{ counts?: CiteCounts | null; still?: boolean }>();
const emit = defineEmits<{ open: [] }>();
const title = computed(() => citeMarkTitle(props.counts));
const gone = computed(() => !!props.counts?.gone && !props.counts.changed);
</script>

<template>
  <span v-if="title && still" class="badge cite-mark still" :class="gone ? 'danger' : 'warn'" :title="title">引用已变</span>
  <button v-else-if="title" type="button" class="badge cite-mark" :class="gone ? 'danger' : 'warn'" :title="title" :aria-label="title" @click.stop="emit('open')">引用已变</button>
</template>

<style scoped>
.cite-mark.still {
  cursor: help;
}
.cite-mark {
  cursor: pointer;
  border: 0;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
}
</style>

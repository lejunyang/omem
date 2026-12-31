<script setup lang="ts">
import Icon from "../../../ui/Icon.vue";

defineProps<{ stale: number; canReview: boolean; open: number; lapsed: number }>();
const emit = defineEmits<{ notice: []; review: [] }>();
</script>

<template>
  <button v-if="stale" class="nav-warn" type="button" @click="emit('notice')"><Icon name="alert" :size="13" />{{ stale }} 页的材料已变化</button>
  <button v-if="canReview" class="nav-warn" type="button" title="未决问题和本人指正" @click="emit('review')">
    <Icon name="chat" :size="13" />
    <span class="question-label">
      <span>未决问题 {{ open }} · 本人指正</span>
      <span v-if="lapsed">已过期 {{ lapsed }}</span>
    </span>
  </button>
</template>

<style scoped>
.nav-warn {
  display: flex;
  gap: 6px;
  align-items: center;
  border: 1px solid color-mix(in srgb, var(--warn) 35%, var(--line));
  background: var(--warn-soft);
  color: var(--warn);
  border-radius: 6px;
  padding: 4px 8px;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}
.question-label {
  display: flex;
  flex-wrap: wrap;
  gap: 0 10px;
  line-height: 1.6;
}
.question-label span {
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
</style>

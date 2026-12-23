<script setup lang="ts">
import Icon from "../../../../ui/Icon.vue";
import type { entryNote } from "../../lib/outline";

/** 目录里“首页”下面的一行：有几个栏目，正在起草，或者有一份等你定。 */
defineProps<{ note: ReturnType<typeof entryNote> }>();
</script>

<template>
  <button type="button" class="entry" aria-haspopup="dialog">
    <Icon name="layers" :size="14" />
    <span class="name">收录提纲</span>
    <span v-if="note.busy" class="spin" aria-hidden="true" />
    <span :class="note.tone ? 'badge warn' : 'note'">{{ note.text }}</span>
  </button>
</template>

<style scoped>
.entry {
  display: flex;
  gap: 7px;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--ink-2);
  font: inherit;
  font-size: 13.5px;
  text-align: left;
  cursor: pointer;
}
.entry:hover {
  background: var(--hover);
}
.name {
  flex: 1;
  min-width: 0;
}
.note {
  font-size: 11.5px;
  color: var(--muted);
  white-space: nowrap;
}
.spin {
  width: 10px;
  height: 10px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: turn 0.8s linear infinite;
}
@keyframes turn {
  to {
    transform: rotate(360deg);
  }
}
</style>

<script setup lang="ts">
import { computed } from "vue";
import { related, type Row } from "../lib/overview";

/** 关联的开发单、发布单，各带读到的状态；没挂到事项上的还没读过，只有名字。 */
const props = defineProps<{ row: Row }>();
const list = computed(() => related(props.row));
</script>

<template>
  <ul v-if="list.length" class="related">
    <li v-for="t in list" :key="t.key">
      <span class="kind">{{ t.kindLabel }}</span>
      <a v-if="t.url" :href="t.url" target="_blank" rel="noreferrer">{{ t.title }}</a><span v-else>{{ t.title }}</span>
      <span v-if="t.status" class="st">{{ t.status }}</span>
    </li>
  </ul>
</template>

<style scoped>
.related { display: grid; gap: 3px; margin: 0; padding: 0; list-style: none; font-size: 12.5px; line-height: 1.5; min-width: 0; }
li { min-width: 0; overflow-wrap: anywhere; }
li > * + * { margin-left: 6px; }
.kind { color: var(--muted); }
.st { white-space: nowrap; color: var(--ink-2); }
.st::before { content: "· "; color: var(--muted); }
</style>

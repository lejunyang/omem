<script setup lang="ts">
import { UD_TABS, udPath, type UdTab } from "../lib/uidesign";

/**
 * 设计's four kinds of things, one tab each at the top of the list column (like CodeTabs): 规范 (design
 * specs), 简报 (the design assistant's briefs), 原型 (prototypes) and 检查 (interface checks). In the
 * order the work goes: the spec constrains, a brief becomes a prototype, checks look at the result.
 */
defineProps<{ current: UdTab }>();
</script>

<template>
  <nav class="ud-tabs" aria-label="设计">
    <router-link v-for="t in UD_TABS" :key="t.id" :to="udPath(t.id)" class="tab" :class="{ on: t.id === current }" :aria-current="t.id === current ? 'page' : undefined">{{ t.label }}</router-link>
  </nav>
</template>

<style scoped>
.ud-tabs {
  display: flex;
  gap: 2px;
  min-width: 0;
}
.tab {
  padding: 4px 8px;
  border-radius: 6px;
  color: var(--ink-2);
  font-size: 13px;
  text-decoration: none;
  white-space: nowrap;
}
.tab:hover {
  color: var(--ink);
}
.tab.on {
  background: var(--hover);
  color: var(--ink);
  font-weight: 600;
}
</style>

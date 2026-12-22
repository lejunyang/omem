<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../api";
import Icon from "../../../ui/Icon.vue";

/** 工作页和事项页上的入口：设了来源、这个人进得去的空间各一个，没有就什么都不显示。 */
const spaces = ref<{ id: string; name: string }[]>([]);
onMounted(async () => { spaces.value = await get<{ id: string; name: string }[]>("/api/tracking/-/spaces").catch(() => []); });
</script>

<template>
  <nav v-if="spaces.length" class="entries" aria-label="团队跟踪">
    <span class="muted"><Icon name="flag" :size="14" />团队跟踪</span>
    <router-link v-for="s in spaces" :key="s.id" :to="`/tracking/${encodeURIComponent(s.id)}`">{{ s.name }}<Icon name="right" :size="12" /></router-link>
  </nav>
</template>

<style scoped>
.entries { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin-bottom: 14px; padding: 8px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); font-size: 13px; min-width: 0; }
.entries > * { display: inline-flex; align-items: center; gap: 5px; min-width: 0; overflow-wrap: anywhere; }
</style>

<script setup lang="ts">
/** “申请删除”的内容（src/context/erasure/request.ts `preview`）：哪份材料的哪几行、理由、会影响什么、答复，一行一项。 */
defineProps<{ rows: { label: string; before: string | null; after: string | null }[] }>();
</script>

<template>
  <dl class="request">
    <template v-for="r in rows" :key="r.label"><dt class="small muted">{{ r.label }}</dt><dd>{{ r.before ?? r.after }}</dd></template>
  </dl>
</template>

<style scoped>
.request { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 10px 18px; margin: 0; padding: 14px 16px; border: 1px solid var(--line); border-radius: var(--radius); align-items: baseline; }
dd { margin: 0; font-size: 14px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
dt { white-space: nowrap; }
</style>

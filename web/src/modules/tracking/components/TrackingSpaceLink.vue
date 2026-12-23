<script setup lang="ts">
/** 空间设置里“团队跟踪”那一块：来源、分列这些在它自己的页面上改。 */
defineProps<{ spaceId: string }>();
</script>

<template>
  <div class="row wrap">
    <span class="hint">订阅需求系统、发布系统里的单子，按团队自己分的列看每件需求现在到哪。</span>
    <router-link :to="`/tracking/${encodeURIComponent(spaceId)}`" class="btn sm">打开团队跟踪</router-link>
  </div>
</template>

<style scoped>
.hint { flex: 1 1 260px; font-size: 13px; color: var(--muted); }
.btn:hover { text-decoration: none; }
</style>

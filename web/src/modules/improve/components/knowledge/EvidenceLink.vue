<script setup lang="ts">
import { refText, see, type Ref } from "../../lib/knowledge";
defineProps<{ entry: Ref; title?: string }>();
</script>

<template>
  <RouterLink v-if="entry.kind === 'page'" :to="'/wiki/' + entry.id" class="linkish" :title="refText(entry)">{{ title || refText(entry) }}</RouterLink>
  <button v-else type="button" class="linkish" :title="refText(entry)" @click="see(entry)">{{ title || refText(entry) }}<template v-if="title && entry.from"> · 第 {{ entry.from }}–{{ entry.to }} 行</template></button>
</template>

<style scoped>
.linkish { overflow-wrap: anywhere; text-align: left; }
</style>

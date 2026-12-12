<script setup lang="ts">
import { computed } from "vue";
import { activeModules } from "./index";
import type { ModulePlace } from "./types";

const props = defineProps<{ place: ModulePlace }>();
const entries = computed(() => activeModules().flatMap(m => {
  const slot = m.slots?.[props.place];
  return slot ? [{ id: m.id, ...slot }] : [];
}));
</script>

<template>
  <template v-for="entry in entries" :key="entry.id">
    <slot :component="entry.component" :title="entry.title">
      <component :is="entry.component" />
    </slot>
  </template>
</template>

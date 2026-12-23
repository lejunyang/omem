<script setup lang="ts">
import { computed } from "vue";
import { dayKey, fromWallDate } from "../../../../lib/time";
import UiDateTime from "../../../../ui/UiDateTime.vue";

/** 选哪一天，写成 `2026-12-30`，不带时刻。 */
const props = defineProps<{ modelValue: string | null; label: string }>();
const emit = defineEmits<{ "update:modelValue": [day: string | null] }>();
const moment = computed(() => (props.modelValue ? fromWallDate(new Date(`${props.modelValue}T09:00:00`)).toISOString() : null));
</script>

<template>
  <UiDateTime date-only :model-value="moment" placeholder="没定" :aria-label="label" @update:model-value="v => emit('update:modelValue', v && dayKey(v))" />
</template>

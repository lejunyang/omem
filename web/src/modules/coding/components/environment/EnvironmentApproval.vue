<script setup lang="ts">
import { ref, watch } from "vue";
import { get, type Ask } from "../../../../api";
import AskCard from "../../../asks/components/AskCard.vue";
import SideSheet from "../../../../ui/SideSheet.vue";
import Skeleton from "../../../../ui/Skeleton.vue";

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: []; answered: [] }>();
const ask = ref<Ask | null>(null), error = ref("");
watch(() => props.id, async (id, _, cleanup) => {
  let current = true;
  cleanup(() => { current = false; });
  ask.value = null;
  error.value = "";
  try {
    const value = await get<Ask>(`/api/asks/${encodeURIComponent(id)}`);
    if (current) ask.value = value;
  } catch (e) { if (current) error.value = (e as Error).message; }
}, { immediate: true });
</script>

<template>
  <SideSheet label="安装工具" tag="编码环境" @close="emit('close')">
    <p v-if="error" class="err" role="alert">{{ error }}</p>
    <AskCard v-else-if="ask" :ask="ask" compact full @answered="emit('answered')" />
    <Skeleton v-else :rows="4" />
  </SideSheet>
</template>

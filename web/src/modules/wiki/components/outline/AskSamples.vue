<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../../api";
import Skeleton from "../../../../ui/Skeleton.vue";
import type { SamplePage } from "../../lib/outline";
import SamplePages from "./SamplePages.vue";

/** 样张写完的那个提问里要看的几页（提问卡片 AskCard 用）：先点开看，再选继续还是先不写。 */
const props = defineProps<{ askId: string }>();
const got = ref<{ spaceId: string; samples: SamplePage[] } | null>(null);
const error = ref("");
watch(() => props.askId, async (id) => {
  got.value = null;
  error.value = "";
  try {
    const r = await get<{ spaceId: string; samples: SamplePage[] }>(`/api/wiki/outline-samples?ask=${encodeURIComponent(id)}`);
    if (id === props.askId) got.value = r;
  } catch (e) {
    if (id === props.askId) error.value = (e as Error).message;
  }
}, { immediate: true });
</script>

<template>
  <p v-if="error" class="small muted">样张列不出来：{{ error }}</p>
  <Skeleton v-else-if="!got" variant="lines" :rows="3" />
  <SamplePages v-else :space="got.spaceId" :samples="got.samples" />
</template>

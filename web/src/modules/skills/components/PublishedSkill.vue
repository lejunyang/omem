<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../api";
import { bilingual as t } from "../../../lib/bilingual";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";

const props = defineProps<{ name: string }>();
const body = ref("");
const loading = ref(true);
const failed = ref(false);
const retry = ref(0);
watch([() => props.name, retry], async ([name], _, onCleanup) => {
  let current = true;
  onCleanup(() => { current = false; });
  body.value = "";
  loading.value = true;
  failed.value = false;
  try {
    const r = await get<{ name: string; status: string; body: string }>(`/api/skills/${encodeURIComponent(name)}`);
    if (!current) return;
    if (r.name !== name || r.status !== "active") failed.value = true;
    else body.value = r.body;
  } catch {
    if (current) failed.value = true;
  } finally {
    if (current) loading.value = false;
  }
}, { immediate: true });
</script>

<template>
  <Skeleton v-if="loading" :rows="6" />
  <p v-else-if="failed" role="alert">{{ t("无法读取已发布的技能。", "Cannot read the published skill.") }}
    <button type="button" class="btn sm" @click="retry++">{{ t("重试", "Retry") }}</button>
  </p>
  <Markdown v-else :source="body" compact />
</template>

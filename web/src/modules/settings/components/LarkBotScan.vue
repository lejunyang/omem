<script setup lang="ts">
import { ref } from "vue";
import { post } from "../../../api";
import { toast } from "../../../store";

const props = defineProps<{ botRef: string }>();
const busy = ref(false);
const link = ref("");

async function scan() {
  if (busy.value) return;
  busy.value = true;
  link.value = "";
  try {
    const r = await post<{ url?: string; error?: string }>(`/api/lark/bot-check/${encodeURIComponent(props.botRef)}/scan`, {});
    if (!r.url) throw new Error(r.error ?? "没有拿到扫码链接");
    const opened = window.open(r.url, "_blank");
    if (!opened) link.value = r.url;
    else {
      opened.opener = null;
      toast("在新页面用飞书扫码确认，确认后会收到通知", "ok");
    }
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <button class="btn sm" :disabled="busy" @click="scan">{{ busy ? "获取中…" : "扫码更新" }}</button>
  <a v-if="link" class="small" :href="link" target="_blank" rel="noopener noreferrer">浏览器拦下了扫码页面，点这里打开</a>
</template>

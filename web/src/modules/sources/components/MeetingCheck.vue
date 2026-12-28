<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, post } from "../../../api";
import { hasCap, moduleOn } from "../../../lib/caps";
import { state, toast } from "../../../store";

const props = defineProps<{ sourceId: string }>();
const url = computed(() => `/api/listen/meeting-check/${encodeURIComponent(props.sourceId)}`);
const member = computed(() => state.me && state.me.role !== "owner" && moduleOn("intake") && hasCap("ask.send") &&
  hasCap("listen.own") ? state.me.id : "");
const available = ref(false);
const busy = ref(false);
let revision = 0;
watch([url, member], async ([path, id], _, cleanup) => {
  const current = ++revision;
  cleanup(() => { revision++; });
  available.value = false;
  busy.value = false;
  if (!id) return;
  const info = await get<{ available: boolean }>(path).catch(() => null);
  if (current === revision) available.value = info?.available === true;
}, { immediate: true });

async function start() {
  if (!available.value || busy.value || !member.value) return;
  const current = revision;
  busy.value = true;
  try {
    const { runId } = await post<{ runId: string }>(url.value);
    if (current === revision) toast("已安排查证，结果只记在这次运行里", "ok", `#/runs/${runId}`);
  } catch (e) {
    if (current === revision) toast((e as Error).message, "error");
  } finally {
    if (current === revision) busy.value = false;
  }
}
</script>

<template>
  <div v-if="member && available" class="row wrap small">
    <button type="button" class="btn sm" :disabled="busy" @click="start">查证会议问题</button>
    <span class="muted">只查当前空间，计入今天的关注额度。结果保存在运行里，不发到会上。</span>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, onServerResync } from "../../../../api";
import SignalList from "./SignalList.vue";
import type { Signal } from "../../lib/signals";

/** 事项页上的提醒（GET /api/tracking/-/items/:id/signals）；没有就不出现。 */
const props = defineProps<{ itemId: string; space: string }>();
const list = ref<Signal[]>([]);
async function load() {
  const id = props.itemId, got = await get<Signal[]>(`/api/tracking/-/items/${encodeURIComponent(id)}/signals`).catch(() => null);
  if (got && id === props.itemId) list.value = got;
}
watch(() => props.itemId, () => { list.value = []; void load(); }, { immediate: true });
const off = onServerEvent(e => { if (e.type === "changed" && e.entity === "item" && e.id === props.itemId) void load(); });
const resync = onServerResync(() => void load());
onBeforeUnmount(() => { off(); resync(); });
</script>

<template>
  <section v-if="list.length" class="item-signals" aria-label="提醒">
    <div class="section-title">提醒</div>
    <SignalList :signals="list" :space="space" :item-id="itemId" />
  </section>
</template>

<style scoped>
.item-signals { display: grid; gap: 6px; min-width: 0; }
</style>

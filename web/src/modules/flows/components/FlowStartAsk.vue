<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { get, onServerEvent, onServerResync, type Ask } from "../../../api";
import AskCard from "../../asks/components/AskCard.vue";

/** 我的事在等我同意按级别自己开始：把那张卡放在事项上，没有工作页、没接飞书的人也答得到。几件一起等的是同一张。 */
const emit = defineEmits<{ answered: [] }>();
const ask = ref<Ask | null>(null), error = ref("");
let seq = 0;
async function load() {
  const n = ++seq;
  try {
    const list = await get<Ask[]>("/api/asks?status=pending");
    if (n === seq) { ask.value = list.find((a) => a.handler === "flow-auto-start") ?? null; error.value = ""; }
  } catch (e) { if (n === seq) error.value = (e as Error).message; }
}
onMounted(load);
const off = onServerEvent((e) => { if (e.type === "ask") void load(); }), resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; off(); resync(); });
</script>

<template>
  <p v-if="error" class="small" role="alert">没取到要你同意的那张卡：{{ error }} <button type="button" class="btn ghost sm" @click="load">重试</button></p>
  <AskCard v-else-if="ask" :key="`${ask.id}:${ask.question}`" :ask="ask" compact full @answered="emit('answered')" />
</template>

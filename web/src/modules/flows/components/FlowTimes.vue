<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../api";

/** 近半年走完的，每段实际花了几个工作日、停住过几件。只有数，不写是哪几件。 */
type Times = { flows: number; few: number; stages: { id: string; name: string; done: number; days: number | null; stuck: number }[] };
const props = defineProps<{ id: string }>();
const times = ref<Times | null>(null), error = ref("");
let seq = 0;
watch(() => props.id, async (id) => {
  const n = ++seq;
  times.value = null; error.value = "";
  try { const t = await get<Times>(`/api/flows/${encodeURIComponent(id)}/times`); if (n === seq) times.value = t; }
  catch (e) { if (n === seq) error.value = (e as Error).message; }
}, { immediate: true });
/** 停住过最多的那一段；样本太少时不说。 */
const worst = () => { const t = times.value!, top = Math.max(...t.stages.map((s) => s.stuck)); return t.flows >= t.few && top > 0 ? t.stages.find((s) => s.stuck === top)!.id : null; };
const spent = (days: number | null, done: number) => !done ? "没有做完过的" : days === null ? `做完过 ${done} 件，还太少，看不出来` : days ? `一般 ${days} 个工作日` : "一般当天做完";
</script>

<template>
  <p v-if="error" class="err small" role="alert">每段花了多久没查到：{{ error }}</p>
  <section v-else-if="times" class="times" aria-label="实际花了多久">
    <h3>实际花了多久</h3>
    <p v-if="!times.flows" class="muted small">近半年还没有走完的。</p>
    <template v-else>
      <p class="muted small">近半年走完或停下的 {{ times.flows }} 件，从轮到它到做完；跳过的和事后补录的不算。</p>
      <ul>
        <li v-for="s in times.stages" :key="s.id"><span class="name">{{ s.name }}</span><span>{{ spent(s.days, s.done) }}</span><span class="muted" :class="{ worst: s.id === worst() }">{{ s.stuck ? `停住过 ${s.stuck} 件${s.id === worst() ? "，最多" : ""}` : "没停住过" }}</span></li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.times { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin-top: 18px; }
.times h3, .times p { margin: 0; }
.times ul { margin: 0; padding: 0; list-style: none; font-size: 13.5px; }
.times li { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.4fr) minmax(0, 1fr); gap: 2px 14px; padding: 6px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.name { font-weight: 550; }
.worst { color: var(--warn); }
.err { margin: 0; color: var(--danger); }
@media (max-width: 760px) { .times li { grid-template-columns: minmax(0, 1fr); } }
</style>

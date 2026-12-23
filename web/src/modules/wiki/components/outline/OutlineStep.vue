<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, type Ask } from "../../../../api";
import { capIn } from "../../../../lib/caps";
import AskCard from "../../../asks/components/AskCard.vue";
import { proposalHref } from "../../../improve/lib/proposals";
import { OUTLINE_KIND, stepText, type OutlineProgress } from "../../lib/outline";
import SamplePages from "./SamplePages.vue";

/** 提纲还没走完的那一步：现在怎么样，轮到谁，下一步点哪里。样张等着定时，提问就在这里答。 */
const props = defineProps<{ space: string; progress: OutlineProgress; manage: boolean; editable: boolean }>();
const emit = defineEmits<{ changed: []; plan: [] }>();
const text = computed(() => stepText(props.progress, props.manage));
const busy = computed(() => props.progress.step === "drafting" || props.progress.step === "sampling");
const run = computed(() => (props.progress.runId && capIn("runs.view", props.space, { own: true }) ? props.progress.runId : null));
const proposal = computed(() => (props.progress.step === "proposed" && props.progress.proposalId ? proposalHref({ kind: OUTLINE_KIND, id: props.progress.proposalId }) : ""));

const ask = ref<Ask | null>(null);
const askError = ref("");
watch(() => props.progress.askId, async (id) => {
  ask.value = null;
  askError.value = "";
  if (!id) return;
  try {
    const got = await get<Ask>(`/api/asks/${encodeURIComponent(id)}`);
    if (id === props.progress.askId && got.status === "pending") ask.value = got;
  } catch (e) {
    if (id === props.progress.askId) askError.value = (e as Error).message;
  }
}, { immediate: true });
</script>

<template>
  <section class="step" aria-label="收录提纲走到哪一步">
    <div class="line" :class="{ yours: text.yours }">
      <span v-if="busy" class="spin" aria-hidden="true" />
      <div class="say" role="status">
        <strong>{{ text.title }}</strong>
        <p v-if="text.hint" class="small">{{ text.hint }}</p>
      </div>
      <a v-if="proposal" class="btn sm" :class="{ primary: text.yours }" :href="proposal">{{ text.yours ? "看提纲，再定" : "看提纲" }}</a>
      <router-link v-if="run" class="btn ghost sm" :to="`/runs/${run}`">看运行</router-link>
      <button v-if="progress.step === 'held' && editable" type="button" class="btn sm primary" @click="emit('plan')">接着写</button>
    </div>
    <p v-if="askError" class="small muted">提问取不出来：{{ askError }}</p>
    <AskCard v-if="ask" :ask="ask" full @answered="emit('changed')" />
    <SamplePages v-else-if="progress.samples?.length" :space="space" :samples="progress.samples" :writing="progress.step === 'sampling'" />
  </section>
</template>

<style scoped>
.step {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  text-align: left;
}
.step > p {
  margin: 0;
}
.line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--sunken);
}
.line.yours {
  background: var(--warn-soft);
}
.say {
  flex: 1 1 240px;
  min-width: 0;
  color: var(--ink);
}
.say p {
  margin: 2px 0 0;
  max-width: none;
  color: var(--ink-2);
}
.spin {
  width: 14px;
  height: 14px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: turn 0.8s linear infinite;
}
@keyframes turn {
  to {
    transform: rotate(360deg);
  }
}
</style>

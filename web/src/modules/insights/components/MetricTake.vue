<script setup lang="ts">
/**
 * How a metric's script has been doing, under its chart: what went wrong and what is being done about
 * it, and the last takes, newest first — what each asked for and brought. The owner can run it now, and
 * say, when its figures disagree with the older ones, that they are the right ones or that it measures something else now.
 */
import { computed, ref, watch } from "vue";
import { post } from "../../../api";
import { fmtTime } from "../../../store";
import { troubleNow, type Metric } from "../lib/metrics";

const props = defineProps<{ metric: Metric; busy: boolean }>();
const emit = defineEmits<{ taken: []; accept: []; basis: [] }>();
const running = ref(false), error = ref(""), all = ref(false);
watch(() => props.metric.id, () => { error.value = ""; all.value = false; });
const recent = computed(() => [...(props.metric.take?.recent ?? [])].reverse());
const shown = computed(() => (all.value ? recent.value : recent.value.slice(0, 3)));
const trouble = computed(() => props.metric.take?.trouble);
const disagrees = computed(() => trouble.value?.kind === "differs" || trouble.value?.kind === "dims");
async function take() {
  const id = props.metric.id;
  running.value = true;
  error.value = "";
  try {
    await post(`/api/metrics/${encodeURIComponent(id)}/take`, {});
    if (id === props.metric.id) emit("taken");
  } catch (e) {
    if (id === props.metric.id) error.value = (e as Error).message;
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <section class="take" aria-label="取数记录">
    <header>
      <h4>取数记录</h4>
      <button v-if="metric.scriptState === 'ready' && metric.schedule !== 'none' && (metric.status === 'active' || metric.status === 'proposed')" type="button" class="btn ghost sm" :disabled="running || busy" @click="take">{{ running ? "正在取…" : "现在取一次" }}</button>
    </header>
    <div v-if="trouble" class="trouble small" role="status">
      <p><strong>{{ troubleNow(metric) }}</strong>{{ trouble.text }}</p>
      <p class="muted">
        <template v-if="metric.take?.asked">已经叫 AI 看过，<a :href="`#/runs/${metric.take.asked.runId}`">那次运行</a>。</template>修好以后，漏掉的日子会自己补上。
      </p>
      <div v-if="disagrees" class="row wrap which">
        <button type="button" class="btn sm" :disabled="busy || running" @click="emit('accept')">脚本的才对，换成它的数</button>
        <button type="button" class="btn sm" :disabled="busy || running" @click="emit('basis')">口径变了，从现在起按新的算</button>
      </div>
    </div>
    <p v-if="error" class="err small" role="alert">{{ error }}</p>
    <ol v-if="shown.length" class="small">
      <li v-for="t in shown" :key="t.at">
        <component :is="t.runId ? 'a' : 'span'" class="at" :href="t.runId ? `#/runs/${t.runId}` : undefined">{{ fmtTime(t.at) }}</component>
        <span :class="['words', { bad: !t.ok }]">{{ t.words }}</span>
      </li>
    </ol>
    <p v-else class="muted small">{{ metric.scriptState === "waiting" ? "脚本等你在卡片上保存，保存以后开始用它取。" : "还没取过。" }}</p>
    <button v-if="recent.length > 3" type="button" class="linkish small" :aria-expanded="all" @click="all = !all">{{ all ? "收起" : `看最近 ${recent.length} 次` }}</button>
  </section>
</template>

<style scoped>
.take { display: grid; gap: 8px; padding-top: 16px; border-top: 1px dashed var(--line); min-width: 0; justify-items: start; }
.take header { display: flex; align-items: center; gap: 12px; }
.take h4 { margin: 0; font-size: 13px; font-weight: 650; }
.take p { margin: 0; }
.trouble { display: grid; gap: 4px; justify-items: start; padding-left: 12px; border-left: 2px solid var(--warn); line-height: 1.6; overflow-wrap: anywhere; }
.trouble strong { font-weight: 650; margin-right: 8px; }
.which { gap: 8px; margin-top: 4px; }
ol { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; width: 100%; }
li { display: grid; grid-template-columns: 9em minmax(0, 1fr); gap: 12px; line-height: 1.6; }
.at { color: var(--muted); font-variant-numeric: tabular-nums; }
.words { color: var(--ink-2); overflow-wrap: anywhere; }
.words.bad { color: var(--danger); }
.err { color: var(--danger); }
.linkish { font: inherit; color: var(--accent); background: none; border: 0; padding: 0; cursor: pointer; }
.linkish:hover { text-decoration: underline; }
@media (max-width: 480px) { li { grid-template-columns: minmax(0, 1fr); gap: 0; } }
</style>

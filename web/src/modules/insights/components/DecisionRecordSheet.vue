<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ApiError, get } from "../../../api";
import { fmtTime } from "../../../store";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { modelLabel } from "../../agent/lib/model-names";
import { choiceName, labelText, materialSections, probabilityList, probText, type DecisionRecordDetail } from "../lib/decision-records";

/** One record of 判断记录: the question as asked, the material it was given, every option's probability. */
const props = defineProps<{ id: string; taskName: (task: string) => string }>();
const emit = defineEmits<{ close: [] }>();

const record = ref<DecisionRecordDetail | null>(null);
const error = ref("");
const loading = ref(false);
let seq = 0;
async function load() {
  const request = ++seq;
  record.value = null;
  error.value = "";
  loading.value = true;
  try {
    const r = await get<DecisionRecordDetail>(`/api/ai/decision/records/${encodeURIComponent(props.id)}`);
    if (request === seq) record.value = r;
  } catch (e) {
    if (request !== seq) return;
    const status = e instanceof ApiError ? e.status : 0;
    error.value = status === 404 ? "这条记录不存在，可能已过 90 天的保留期。" : status === 403 ? "只有本人能看判断记录。" : `读不到这条记录：${(e as Error).message}`;
  } finally {
    if (request === seq) loading.value = false;
  }
}
watch(() => props.id, load, { immediate: true });

const probs = computed(() => probabilityList(record.value?.probabilities ?? {}));
const sections = computed(() => materialSections(record.value?.material));
const label = computed(() => (record.value ? labelText(record.value) : null));
const sameQuestion = computed(() => !!record.value && record.value.questionId === record.value.task);
</script>

<template>
  <SideSheet label="判断记录" tag="判断记录" :width="680" @close="emit('close')">
    <template #head>
      <span v-if="record" class="head-title ellipsis">{{ taskName(record.task) }}<span class="muted"> · {{ fmtTime(record.at) }}</span></span>
    </template>
    <Skeleton v-if="loading" variant="text" :rows="6" />
    <p v-else-if="error" class="hint" role="alert">{{ error }}</p>
    <div v-else-if="record" class="detail">
      <section class="block">
        <div class="k">问的是<code v-if="!sameQuestion" class="qid">{{ record.questionId }}</code></div>
        <p class="question">{{ record.question || "（没有记下问法）" }}</p>
      </section>

      <section class="block">
        <div class="k">回答</div>
        <div v-if="!record.choice" class="muted small">这个模型没答上。</div>
        <ul v-else class="probs">
          <li v-for="p in probs" :key="p.key" :class="{ chosen: p.key === record.choice }">
            <span class="p-name">{{ p.name }}</span>
            <span class="p-val mono">{{ probText(p.value) }}</span>
            <span v-if="p.key === record.choice" class="small muted">模型选的</span>
          </li>
        </ul>
        <dl class="meta small">
          <dt>模型</dt><dd :title="modelLabel(record.model)">{{ modelLabel(record.model) || "—" }}</dd>
          <dt>级别</dt><dd>{{ record.tier != null ? `第 ${record.tier} 级` : "没分级" }}<span v-if="record.shadow" class="badge">影子</span></dd>
          <dt>门槛</dt><dd class="mono">{{ record.threshold }}</dd>
          <dt>采用</dt><dd>{{ record.shadow ? "影子模型只记结果，不参与决定" : record.adopted ? `采用了，按“${choiceName(record.taken || record.choice)}”处理` : "没采用" }}</dd>
          <template v-if="record.adopted && record.taken && record.taken !== record.choice"><dt>改判</dt><dd>把握不到门槛，从“{{ choiceName(record.choice) }}”改按“{{ choiceName(record.taken) }}”</dd></template>
          <dt>抽查</dt>
          <dd>
            <span v-if="label" class="badge" :class="label.tone">{{ label.text }}</span>
            <span v-else class="muted">还没有事后结果</span>
            <span v-if="record.labelWhy" class="why">{{ record.labelWhy }}</span>
          </dd>
          <template v-if="record.runId"><dt>运行</dt><dd><router-link :to="`/runs/${record.runId}`">看这次运行</router-link></dd></template>
        </dl>
      </section>

      <section class="block">
        <div class="k">给它的材料</div>
        <p v-if="!sections.length" class="muted small">没有留下材料。</p>
        <div v-for="s in sections" :key="s.key" class="mat">
          <div class="mat-key small">{{ s.key }}</div>
          <pre class="mat-text">{{ s.text || "（空）" }}</pre>
        </div>
        <p class="hint">材料只留在这台设备上，保留 90 天。</p>
      </section>
    </div>
  </SideSheet>
</template>

<style scoped>
.head-title {
  min-width: 0;
  font-weight: 600;
}
.detail {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 20px;
}
.block {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
}
.k {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.qid {
  font-weight: 400;
}
.question {
  margin: 0;
  font-size: 14px;
  line-height: 1.7;
  white-space: pre-wrap;
}
.probs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.probs li {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  color: var(--ink-2);
}
.probs li.chosen .p-name,
.probs li.chosen .p-val {
  color: var(--ink);
  font-weight: 650;
}
.p-val {
  font-size: 13px;
}
.meta {
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  gap: 6px 12px;
  margin: 4px 0 0;
}
.meta dt {
  color: var(--muted);
}
.meta dd {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 0;
  min-width: 0;
}
.why {
  color: var(--ink-2);
}
.mat {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  min-width: 0;
}
.mat-key {
  font-weight: 600;
  color: var(--ink-2);
}
.mat-text {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--sunken);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>

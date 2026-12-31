<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../../api";
import { state } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import SideSheet from "../../../../ui/SideSheet.vue";
import ReviewReceipts from "./ReviewReceipts.vue";
import { approvalStates } from "../../lib/overview";

const props = defineProps<{ item: string; stage: string }>();
const emit = defineEmits<{ close: [] }>();
type Person = { id: string; name: string };
type Evidence = {
  at: string; item: string; title: string; round: number; label: string;
  current: { status: string; person?: Person; version?: string; asOf?: string; assignedByName?: string };
  rotation?: { label: string; person?: Person };
  history?: { item: string; title: string; person: Person; at: string; outcome: string }[];
  next: string;
};
const page = (id: string) => state.me?.role === "owner" ? "/work/" + encodeURIComponent(id) + "?tab=flow" : "/items/" + encodeURIComponent(id) + "/flow";
const date = (iso: string) => new Date(iso).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const report = ref<Evidence>(), error = ref(""), busy = ref(false);
let seq = 0;
async function load(history = false) {
  const id = ++seq;
  report.value = undefined;
  error.value = "";
  busy.value = true;
  try {
    const args = new URLSearchParams({ stage: props.stage, ...(history && { history: "1" }) });
    const result = await get<Evidence>("/api/items/" + encodeURIComponent(props.item) + "/flow/reviewers?" + args);
    if (seq === id) report.value = result;
  } catch (e) {
    if (seq === id) error.value = (e as Error).message;
  } finally {
    if (seq === id) busy.value = false;
  }
}
watch(() => [props.item, props.stage], () => load(), { immediate: true });
</script>

<template>
  <SideSheet label="核对验收人" tag="核对验收人" :width="510" @close="emit('close')">
    <template #tools><button class="btn ghost sm" type="button" :disabled="busy" @click="load(!!report?.history)">刷新</button></template>
    <section class="checks">
      <Skeleton v-if="busy" :rows="4" />
      <div v-else-if="error" role="alert">{{ error }}</div>
      <template v-else-if="report">
        <div>
          <div class="muted small">第 {{ report.round }} 轮 · {{ report.label }}</div>
          <h2>{{ report.title }}</h2>
        </div>
        <section>
          <h3>本轮指派</h3>
          <div class="reviewer"><template v-if="report.current.person">{{ report.current.person.name }} · </template>{{ approvalStates[report.current.status] }}</div>
          <div v-if="report.current.assignedByName">由{{ report.current.assignedByName }}指定</div>
          <div v-if="report.current.version">{{ report.current.version }}</div>
          <div v-if="report.current.asOf" class="muted small">决定于 {{ date(report.current.asOf) }}</div>
          <router-link :to="page(report.item)">查看本轮流程</router-link>
        </section>
        <section v-if="report.rotation">
          <h3>当前分工 · {{ report.rotation.label }}</h3>
          <div>{{ report.rotation.person?.name ?? "暂无符合独立验收条件的轮值人" }}</div>
        </section>
        <section v-if="['assign','review'].includes(report.current.status)">
          <h3>以往验收</h3>
          <div class="muted small">同一话题和工作线、相同流程和阶段的最近 90 天，最多 5 条。仅供选人参考。</div>
          <button v-if="!report.history" type="button" class="btn sm" @click="load(true)">查以往决定</button>
          <div v-else-if="!report.history.length">没有可用的验收记录。</div>
          <div v-for="row in report.history" :key="row.item" class="past">
            <router-link :to="page(row.item)">{{ row.title }}</router-link>
            <div>{{ row.person.name }} · {{ approvalStates[row.outcome] }} · {{ date(row.at) }}</div>
          </div>
        </section>
        <div class="next">{{ report.next }}</div>
        <ReviewReceipts v-if="state.me?.role === 'owner' && report.current.version && report.current.person"
          :key="report.at" :item="report.item" :stage="stage" :reviewer="report.current.person.id" :version="report.current.version" />
        <div class="muted small">在 {{ date(report.at) }} 核实。查看不会发卡或更改指派。</div>
      </template>
    </section>
  </SideSheet>
</template>

<style scoped>
.checks { display: grid; gap: 20px; padding: 16px 20px 24px; line-height: 1.6; font-size: 14px; overflow-wrap: anywhere; }
.checks h2 { font-size: 19px; margin: 4px 0 0; }
.checks h3 { margin: 0 0 3px; font-size: 13px; color: var(--ink-2); font-weight: 550; }
.checks section { display: grid; justify-items: start; gap: 5px; border-top: 1px solid var(--line); padding-top: 14px; }
.checks .btn { margin-top: 6px; }
.reviewer { font-weight: 600; font-size: 16px; }
.past { margin-top: 6px; }
.next { background: var(--bg); border-radius: var(--radius); padding: 10px 12px; }
</style>

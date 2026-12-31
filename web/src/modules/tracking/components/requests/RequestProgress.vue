<script setup lang="ts">
import { ref, watch } from "vue";
import ReviewEvidence from "./ReviewEvidence.vue";
import { approvalStates, type RequestSummary } from "../../lib/overview";

const props = defineProps<{ item: string; request: RequestSummary; status: string | null }>();
const examining = ref("");
watch([() => props.item, () => props.request.inspectionVersion], () => { examining.value = ""; });
const reviewing = (id: string) => props.request.reviews?.some(r => r.id === id);
const states: Record<string, string> = { doing: "进行中", gated: "等确认", blocked: "受阻", stale: "待复核" };
</script>

<template>
  <div class="request">
    <span v-if="!request.current.length && !request.reviews?.length" class="muted">{{ status === "done" ? "事项已完成" : "已受理" }}</span>
    <div v-for="s in request.current.filter(s => !reviewing(s.id))" :key="s.id">
      <strong>{{ s.name }}</strong> · {{ states[s.state] ?? s.state }}<template v-if="s.assignee"> · {{ s.assignee.name }}</template>
    </div>
    <div v-for="r in request.reviews" :key="r.id" class="approval">
      <strong>{{ r.stage }}</strong> · {{ approvalStates[r.status] ?? r.status }}<template v-if="r.reviewer"> · {{ r.reviewer.name }}</template>
      <button v-if="request.inspectionVersion" type="button" class="btn ghost sm" @click="examining = r.id">核对人选</button>
      <ReviewEvidence v-if="request.inspectionVersion && examining === r.id" :item="item" :stage="r.id" @close="examining = ''" />
    </div>
  </div>
</template>

<style scoped>
.request { display: grid; gap: 3px; line-height: 1.5; font-size: 13px; overflow-wrap: anywhere; color: var(--ink-2); }
.approval .btn { margin-inline-start: 5px; }
.request strong { font-weight: 550; color: var(--ink); }
</style>

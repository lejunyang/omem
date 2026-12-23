<script setup lang="ts">
import HelpText from "../../../ui/HelpText.vue";
import { ref, watch } from "vue";

/**
 * How much runs at once overall: omem's own slots (background tasks, conversations), the default limit
 * of each model, the default quota thresholds, and how many model requests each background lane may
 * send in a day (unset: no cap). Each backend's own limits and its account's quota are in its block
 * (AiBackend.vue).
 */
type Lane = "P1" | "P2" | "P3";
/** An emptied number input gives "", which means no cap. */
type Cap = number | "" | null;
type Value = { concurrency: number; interactiveConcurrency: number; perModel: number; codePerMember: number; quotaAvoidAbove: number; quotaPerDayBelow: number; lanes: Record<Lane, Cap> };
const LANES: { id: Lane; label: string; hint: string }[] = [
  { id: "P1", label: "保时效", hint: "有人找你、规则、关注、事项、流程、持续跟进" },
  { id: "P2", label: "常规", hint: "材料精读、沉淀、复核、巡检、日报" },
  { id: "P3", label: "可延迟", hint: "存量整理、补写、做梦、抽检、重答" },
];
const props = defineProps<{ value: Value }>();
const emit = defineEmits<{ save: [value: Value] }>();
const draft = ref<Value>({ concurrency: 2, interactiveConcurrency: 4, perModel: 3, codePerMember: 2, quotaAvoidAbove: 90, quotaPerDayBelow: 0, lanes: { P1: null, P2: null, P3: null } });
// The parent passes a fresh object on every render: reset the draft only when the saved values change.
watch(() => JSON.stringify(props.value), (v) => { draft.value = JSON.parse(v); }, { immediate: true });
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(Number(n) || 0)));
const cap = (n: Cap) => n === "" || n === null || !Number.isFinite(Number(n)) ? null : clamp(Number(n), 0, 1_000_000);
function save() {
  const d = draft.value;
  emit("save", {
    concurrency: clamp(d.concurrency, 1, 32),
    interactiveConcurrency: clamp(d.interactiveConcurrency, 1, 16),
    perModel: clamp(d.perModel, 1, 32),
    codePerMember: clamp(d.codePerMember, 1, 16),
    quotaAvoidAbove: clamp(d.quotaAvoidAbove, 50, 100),
    quotaPerDayBelow: Math.max(0, Math.min(100, Number(d.quotaPerDayBelow) || 0)),
    lanes: { P1: cap(d.lanes.P1), P2: cap(d.lanes.P2), P3: cap(d.lanes.P3) },
  });
}
</script>

<template>
  <div class="card pad stack">
    <div class="section-title">并行</div>
    <HelpText>按有没有人在等分两类。有人在等的回答（本人、成员、来问机器人的同事刚发的消息）按人算，每个人各有这么多个，一个人的长对话不占别人的位置，所有人合起来最多三个人的量，调模型时也排在后台前面。其余都是后台任务，共用一个总数：整理、Wiki、评审、存量整理的每一批，以及唤醒、持续跟进、有人找你、规则与会议这些没人在等的轮次（它们排在批量整理前面）。每个模型另有上限，满了的任务换到这个角色配置过的其他模型和兜底，都满了就排队。成员交办的编码和分支评审还按人算，每位成员同时最多这么多件，多出来的排队，不挡别人；你自己的不受这个限制。各后端自己的上限在上面各后端的“用量”里。</HelpText>
    <div class="grid">
      <label class="field"><span>后台任务（含唤醒、持续跟进、有人找你、规则与会议）同时最多（1–32）</span><input v-model.number="draft.concurrency" class="input" type="number" inputmode="numeric" min="1" max="32" /></label>
      <label class="field"><span>每人的对话（有人在等的回答）同时最多（1–16）</span><input v-model.number="draft.interactiveConcurrency" class="input" type="number" inputmode="numeric" min="1" max="16" /></label>
      <label class="field"><span>每个模型默认最多（1–32）</span><input v-model.number="draft.perModel" class="input" type="number" inputmode="numeric" min="1" max="32" /></label>
      <label class="field"><span>每位成员交办的编码同时最多（1–16）</span><input v-model.number="draft.codePerMember" class="input" type="number" inputmode="numeric" min="1" max="16" /></label>
    </div>
    <div class="section-title">额度快用完时（默认）</div>
    <HelpText>按读到的 Codex、Claude Code 套餐额度，满足任一条件的账号排到最后：后台任务先用别的后端，助手交办时也会看到“避开”。你自己的对话和点名用它的任务不受影响。单个账号可以在它的“用量”里另设。</HelpText>
    <div class="grid">
      <label class="field"><span>任一窗口用到（%）以上（100 = 不看）</span><input v-model.number="draft.quotaAvoidAbove" class="input" type="number" inputmode="numeric" min="50" max="100" /></label>
      <label class="field"><span>周额度每天剩不到（%/天，0 = 不看）</span><input v-model.number="draft.quotaPerDayBelow" class="input" type="number" inputmode="decimal" min="0" max="100" step="0.5" /></label>
    </div>
    <div class="section-title">后台每天最多发多少次模型请求</div>
    <HelpText>后台的活按紧急程度分三档，各自可以设一个每天的上限，留空就是不限。到了上限，这一档当天剩下的活排到零点以后再做，服务状态会提醒一次；你自己的对话和别人在等的回答不受限制。想给对话留出额度，就让三档之和低于供应方每天给的次数。每档今天发了多少、拦下多少，在数据页“花费”的“发了多少次模型请求”里看。</HelpText>
    <div class="grid">
      <label v-for="l in LANES" :key="l.id" class="field"><span>{{ l.label }}（{{ l.hint }}）</span><input v-model.number="draft.lanes[l.id]" class="input" type="number" inputmode="numeric" min="0" placeholder="不限" :aria-label="`${l.label}每天最多发多少次`" /></label>
    </div>
    <div class="row wrap"><span class="spacer" /><button class="btn primary sm" @click="save">保存</button></div>
  </div>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
}
</style>

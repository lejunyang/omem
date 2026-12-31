<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { get, put } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import Skeleton from "../../../../ui/Skeleton.vue";

const props = defineProps<{ item: string; stage: string; version: string; reviewer: string }>();
type Action = {
  outcome: "passed" | "failed"; base: string; text: string; until?: string;
  state: "manual" | "armed" | "reserved" | "sent" | "unknown" | "declined" | "waiting";
  counts: { manual: number; once: number; declined: number; unknown: number };
};
type Plan = {
  title: string; channel: string; chat: string; topic: string; reply: string;
  reviewer: string; version: string; actions: Action[];
};
const states = {
  manual: "逐条确认", armed: "已允许一次", reserved: "发送前核实中", sent: "已送达", unknown: "结果待核实，不自动重发",
  declined: "已决定不发", waiting: "未见送达记录，请核对原卡",
};
const endpoint = "/api/items/" + encodeURIComponent(props.item) + "/flow/receipt";
const plan = ref<Plan>(), busy = ref(false), error = ref("");
const label = (a: Action) => a.outcome === "passed" ? "通过" : "未通过";
let cancelled = false;
onBeforeUnmount(() => { cancelled = true; });

async function load(a?: Action) {
  const enable = a?.state === "manual", target = plan.value;
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    if (a && target) {
      if (enable && !await confirmDialog(`仅在验收${label(a)}时回复一次？`, {
        message: `由机器人回到「${target.title}」中的原消息。\n${a.text}\n\n只对本版有效，24 小时内未决定就恢复逐条确认。不会替验收人决定或发布。`,
        okText: "允许一次",
      })) return;
      if (cancelled) return;
      await put(endpoint, { stage: props.stage, outcome: a.outcome, base: a.base, enable });
    }
    const result = await get<Plan>(endpoint + "?" + new URLSearchParams({ stage: props.stage }));
    if (cancelled) return;
    if (result.reviewer !== props.reviewer || result.version !== props.version)
      throw new Error("验收人或版本已变化，请刷新核对人选面板。");
    plan.value = result;
  } catch (e) {
    plan.value = undefined;
    error.value = (e as Error).message;
  } finally { busy.value = false; }
}
</script>

<template>
  <section class="receipts">
    <h3>原话题回执</h3>
    <button v-if="!plan" type="button" class="btn sm" :disabled="busy" @click="load()">核对回执范围</button>
    <div v-if="error" class="small muted" role="alert">{{ error }}</div>
    <Skeleton v-if="busy && !plan" :rows="2" />
    <template v-if="plan">
      <div class="small">{{ plan.title }} · {{ plan.channel }}</div>
      <details class="muted small">
        <summary>原消息位置</summary>
        群 {{ plan.chat }} · 话题 {{ plan.topic }} · 消息 {{ plan.reply }}
      </details>
      <div class="small muted">下方按结果分别统计这个话题近 30 天的回执，每类最多 30 次。记录仅供判断。</div>
      <article v-for="a in plan.actions" :key="a.outcome">
        <div class="headline">
          <strong>验收{{ label(a) }}</strong>
          <span class="small">{{ states[a.state] }}</span>
        </div>
        <p>{{ a.text }}</p>
        <div class="counts muted small">
          <span>确认后送达 {{ a.counts.manual }}</span>
          <span>预先允许后送达 {{ a.counts.once }}</span>
          <span>不发 {{ a.counts.declined }}</span>
          <span>待核实 {{ a.counts.unknown }}</span>
        </div>
        <div v-if="a.until" class="small">有效至 {{ new Date(a.until).toLocaleString("zh-CN", { hour12: false }) }}</div>
        <button v-if="['armed','reserved','manual'].includes(a.state)" type="button" class="btn sm"
          :aria-label="(a.state === 'manual' ? '预先允许' : '恢复逐条确认') + '验收' + label(a) + '回执'"
          :disabled="busy" @click="load(a)">{{ a.state === "manual" ? "预先允许一次" : "恢复逐条确认" }}</button>
      </article>
      <div v-if="plan.actions.length > 1" class="small muted">只发上面的固定文字。换人、换版、重启服务或更换机器人后需要重新确认。</div>
    </template>
  </section>
</template>

<style scoped>
.receipts, article { display: grid; justify-items: start; gap: 7px; min-width: 0; overflow-wrap: anywhere; }
.receipts { padding-top: 15px; border-top: 1px solid var(--line); }
.receipts h3 { font-size: 14px; font-weight: 550; margin: 0; }
article { width: 100%; padding: 12px 0; border-bottom: 1px solid var(--line); }
.counts { display: flex; flex-wrap: wrap; gap: 2px 12px; }
.headline { display: flex; justify-content: space-between; width: 100%; flex-wrap: wrap; gap: 6px; }
article p { margin: 0; font-size: 14px; }
details { max-width: 100%; cursor: pointer; }
</style>

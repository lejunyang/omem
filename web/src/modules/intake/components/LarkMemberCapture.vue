<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { kindOn } from "../../../lib/caps";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { policyKinds, policyLabel, policyOptions, type Policy, type PolicyKind } from "../lib/capture-policy";
import LarkDocExclusions from "./LarkDocExclusions.vue";

/**
 * What of a member's own Feishu is saved into omem (src/adapters/channels/lark/lark-member-capture.ts): a switch for
 * each thing they granted, and what the chats of each kind do. Granting a feature alone saves no chat.
 */
type Kind = "group" | "p2p" | "docs" | "calendar" | "minutes";
const props = defineProps<{ capture: Record<Kind, boolean>; granted: string[] }>();
const emit = defineEmits<{ change: [patch: Partial<Record<Kind, boolean>>] }>();

const ROWS: { kind: Kind; feature: string; label: string; on: string; off: string }[] = [
  { kind: "group", feature: "messages", label: "群聊", on: "你所在的群", off: "先授权“群聊消息”" },
  { kind: "p2p", feature: "messages-p2p", label: "单聊", on: "你和别人的私聊", off: "先授权“单聊消息”" },
  { kind: "docs", feature: "docs", label: "读过的文档", on: "你最近打开过的飞书文档，连同它们链接的文档", off: "先授权“文档与知识库”" },
  { kind: "calendar", feature: "calendar", label: "日程", on: "昨天到未来一周的日程", off: "先授权“日程”" },
  { kind: "minutes", feature: "minutes", label: "妙记", on: "你参加的会议的总结、待办和逐字稿", off: "先授权“妙记与会议”" },
];
const has = (feature: string) => props.granted.includes(feature);
const chats = computed(() => ROWS.slice(0, 2));
const others = computed(() => ROWS.slice(2));
const saves = (kind: Kind) => props.capture[kind] && has(ROWS.find((r) => r.kind === kind)!.feature);

type Policies = { defaults: Record<PolicyKind, Policy>; own: Partial<Record<PolicyKind, Policy>> };
const policies = ref<Policies | null>(null);
const failed = ref(false);
/** Only the kinds the switches above let in. */
const kinds = computed(() => policyKinds.filter(({ kind }) => (saves("group") && kind !== "p2p" && kind !== "bot") || (saves("p2p") && kind !== "group" && kind !== "topic")));
const optionsOf = (kind: PolicyKind) => [
  { value: "" as const, label: `默认（${policyLabel[policies.value!.defaults[kind]]}）`, hint: "跟着 omem 主人设的来" },
  ...policyOptions,
];
async function load() {
  failed.value = false;
  policies.value = await get<Policies>("/api/lark/chat-policies").catch(() => ((failed.value = true), null));
}
async function setPolicy(kind: PolicyKind, policy: Policy | "") {
  try {
    policies.value = await put<Policies>("/api/lark/chat-policies", { kind, policy: policy || null });
    toast(policy ? `已改为：${policyLabel[policy]}` : "已恢复默认", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
onMounted(load);
</script>

<template>
  <div class="stack tight capture">
    <strong class="small">采集到 omem</strong>
    <template v-if="kindOn('chats')">
      <p class="muted small">授权消息只让助手在你让它看时读。要把聊天保存到你的个人空间，在这里打开；默认不采集。每次读最近活跃的 30 个会话，已经在共享空间里的群不再存一份，你和 omem 机器人的对话不收。</p>
      <div v-for="r in chats" :key="r.kind" class="row wrap line">
        <div class="stack tight grow"><span>{{ r.label }}</span><span class="muted small">{{ has(r.feature) ? r.on : r.off }}</span></div>
        <UiCheckbox :model-value="capture[r.kind]" switch size="sm" :disabled="!has(r.feature)" :aria-label="`采集${r.label}`" @change="(v) => emit('change', { [r.kind]: v })" />
      </div>
      <div v-if="kinds.length" class="stack tight line">
        <span class="muted small">不同的会话怎么处理。改了以后从下一批新消息起生效，已经存下的不变。</span>
        <div v-if="failed" class="row wrap small"><span class="warn-text">没读到现在的设置</span><button class="btn ghost sm" @click="load">再试一次</button></div>
        <Skeleton v-else-if="!policies" variant="lines" :rows="kinds.length" />
        <div v-for="k in kinds" v-else :key="k.kind" class="row wrap kind">
          <div class="stack tight grow"><span>{{ k.label }}</span><span v-if="k.hint" class="muted small">{{ k.hint }}</span></div>
          <UiSelect :model-value="policies.own[k.kind] ?? ''" size="sm" width="200px" :aria-label="`${k.label}的处理方式`" :options="optionsOf(k.kind)" @change="(v) => setPolicy(k.kind, v)" />
        </div>
      </div>
    </template>
    <template v-for="r in others" :key="r.kind">
      <div class="row wrap line">
        <div class="stack tight grow"><span>{{ r.label }}</span><span class="muted small">{{ has(r.feature) ? r.on : r.off }}</span></div>
        <UiCheckbox :model-value="capture[r.kind]" switch size="sm" :disabled="!has(r.feature)" :aria-label="`采集${r.label}`" @change="(v) => emit('change', { [r.kind]: v })" />
      </div>
      <LarkDocExclusions v-if="r.kind === 'docs' && has(r.feature)" :disabled="!capture.docs" />
    </template>
  </div>
</template>

<style scoped>
.line {
  border-top: 1px solid var(--line);
  padding-top: 6px;
  gap: 8px;
  min-width: 0;
}
.kind {
  gap: 8px;
  min-width: 0;
}
.grow {
  flex: 1;
  min-width: 0;
}
</style>

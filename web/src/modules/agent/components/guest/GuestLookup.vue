<script setup lang="ts">
import { computed, onMounted } from "vue";
import ChipPicker from "../../../../ui/ChipPicker.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import { aiOld, aiPolicy, effectiveGroups, loadAiOld, loadAiPolicy } from "../../lib/ai-policy";
import { blankLookup, type GuestLookup } from "../../lib/guest-mode";
import type { Probe } from "../../lib/probes";
import AiUseList from "../AiUseList.vue";

/**
 * 查数的小助手 of a guest profile (`guest.lookup`): a second agent that starts together with the answer and
 * only looks data up. What it finds goes to the group first, then to the one still working on the cause.
 */
type Backend = { id: string; name?: string; installed: boolean; transport?: string; model?: string; effort?: string; probe?: Probe | null };
const props = defineProps<{ modelValue: GuestLookup | undefined; backends: Backend[]; skills: { value: string; label?: string; hint?: string }[] }>();
const emit = defineEmits<{ "update:modelValue": [value: GuestLookup | undefined] }>();
onMounted(() => {
  void loadAiPolicy();
  void loadAiOld();
});
const policy = computed(() => aiPolicy.data?.backends ?? []);
const groups = computed(() => effectiveGroups(aiPolicy.data?.groups, aiOld.data?.tiers, aiOld.data?.candidates));
const patch = (p: Partial<GuestLookup>) => props.modelValue && emit("update:modelValue", { ...props.modelValue, ...p });
/** Named here, it stays within them: a bigger model stepping in would take the main one's place in the queue. */
function setUse(use: string[]) {
  const { ai: _drop, ...rest } = props.modelValue!;
  emit("update:modelValue", use.length ? { ...rest, ai: { ...props.modelValue!.ai, use, strict: true } } : rest);
}
const minutes = (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : NaN;
};
</script>

<template>
  <div class="field">
    <UiCheckbox :model-value="!!modelValue" switch @change="(v: boolean) => emit('update:modelValue', v ? blankLookup() : undefined)">查数的小助手：另一个 AI 同时开始，只查数据</UiCheckbox>
    <small class="hint">查到的先发到群里，再交给正在找原因的那个。它用同一份命令名单，不下判断。</small>
    <div v-if="modelValue" class="lookup">
      <label class="field">
        <span>要查什么</span>
        <textarea class="input" rows="5" :value="modelValue.task" placeholder="如：消息里有订单号时，查订单状态、最近一次失败的时间和报错原文；有账号时，查账号状态和主体。" @input="patch({ task: ($event.target as HTMLTextAreaElement).value })" />
        <small v-if="!modelValue.task.trim()" class="err small">写了才能保存</small>
        <small v-else class="hint">写清怎么认出对象、用哪几条命令、要哪几项。</small>
      </label>
      <div class="field">
        <span>用哪个 AI</span>
        <AiUseList :model-value="modelValue.ai?.use ?? []" :groups="groups" :policy="policy" :backends="backends" empty-text="和档案一样" @update:model-value="setUse" />
        <small class="hint">选一个快的小模型。和档案用不同的模型，就不会抢同一份限额。</small>
      </div>
      <div class="field">
        <span>技能</span>
        <ChipPicker :model-value="modelValue.skills" :options="skills" add-label="＋ 技能" @update:model-value="(v) => patch({ skills: v })" />
      </div>
      <label class="limit">最多查 <input class="input sm num" type="number" min="1" max="10" step="1" :value="modelValue.minutes" aria-label="小助手最多查几分钟" @input="patch({ minutes: minutes(($event.target as HTMLInputElement).value) })" /> 分钟</label>
    </div>
  </div>
</template>

<style scoped>
.lookup {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
  padding-left: 12px;
  border-left: 2px solid var(--line);
}
.limit {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  white-space: nowrap;
}
.num {
  width: 84px;
}
.err {
  color: var(--danger);
}
</style>

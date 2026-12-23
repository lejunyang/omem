<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { hasPerm } from "../../../../lib/caps";
import UiSelect from "../../../../ui/UiSelect.vue";
import { answerLists, profileTemplates } from "../../lib/answer-lists";
import type { AnswerLists } from "../../lib/answers";

/**
 * 选一份消息模板：规则的 Agent 动作、Agent 档案、关注和持续跟进共用。空字符串是没选，第一项写明那样会按哪一份：
 * `spec` 是处理它的档案，档案选了就按档案的，没选按全局默认的那份。下面一行说选中的这份会怎么写。
 */
const props = defineProps<{ modelValue: string | null | undefined; spec?: string; size?: "sm" | "md" }>();
const emit = defineEmits<{ "update:modelValue": [id: string] }>();

const lists = ref<AnswerLists | null>(null);
const picks = ref<Map<string, string | undefined> | null>(null);
onMounted(() => void answerLists().then((l) => (lists.value = l)).catch(() => {}));
/** 主助手不是档案，没有自己选的模板。 */
const profile = computed(() => (props.spec === "assistant" ? "" : props.spec ?? ""));
watch(() => !!profile.value, (on) => { if (on) void profileTemplates().then((m) => (picks.value = m)).catch(() => {}); }, { immediate: true });

const find = (id: string | null | undefined) => lists.value?.templates.find((t) => t.id === id);
const fromSpec = computed(() => (profile.value ? find(picks.value?.get(profile.value)) : undefined));
/** 没选时会按哪一份；档案的清单读不到（没有这个权限）就说不准，不写名字。 */
const usual = computed(() => find(lists.value?.defaultTemplate));
const fallback = computed(() => (profile.value && !picks.value ? undefined : fromSpec.value ?? usual.value));
const fallbackHint = computed(() => {
  if (fromSpec.value) return `档案 ${profile.value} 选的是这一份`;
  if (!profile.value) return "都没选时用这一份";
  return picks.value ? `档案 ${profile.value} 没选，用默认的` : `档案 ${profile.value} 选了就按它的，没选按“${usual.value?.name ?? ""}”`;
});
const options = computed(() => {
  const list = (lists.value?.templates ?? []).map((t) => ({ value: t.id, label: t.name, hint: t.description }));
  const gone = lists.value && props.modelValue && !find(props.modelValue);
  return [
    { value: "", label: fallback.value ? `按默认（${fallback.value.name}）` : "按默认", hint: fallbackHint.value },
    ...list,
    ...(gone ? [{ value: props.modelValue!, label: `${props.modelValue}（已经删掉了）`, hint: "现在按默认的写，换一份或选“按默认”" }] : []),
  ];
});
const now = computed(() => (props.modelValue && find(props.modelValue)) || fallback.value);
</script>

<template>
  <div class="template-select">
    <UiSelect :model-value="modelValue ?? ''" :size="size" width="100%" :options="options" :disabled="!lists" aria-label="消息模板" @change="(v) => emit('update:modelValue', v as string)" />
    <p v-if="now" class="hint muted small">第一句写{{ now.first }}<template v-if="now.limits.body">；整条不超过 {{ now.limits.body }} 字</template>。<router-link v-if="hasPerm('agents.manage')" :to="{ path: '/agents', query: { tab: 'answers', kind: 'templates', id: now.id } }">看全文</router-link></p>
  </div>
</template>

<style scoped>
.template-select {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.template-select > :first-child {
  max-width: 280px;
}
.hint {
  margin: 0;
}
</style>

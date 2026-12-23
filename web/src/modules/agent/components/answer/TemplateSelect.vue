<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { hasPerm } from "../../../../lib/caps";
import UiSelect from "../../../../ui/UiSelect.vue";
import { answerLists, profileTemplates } from "../../lib/answer-lists";
import { templatesFor, type AnswerLists, type Template } from "../../lib/answers";

/**
 * 选一份消息模板或文档模板（`use`）：规则的 Agent 动作、Agent 档案、关注和持续跟进共用。空字符串是没选，第一项写明那样会按哪一份：
 * `spec` 是处理它的档案，档案选了就按档案的，没选时消息按全局默认的那份，文档就是不指定。下面一行说选中的这份会怎么写。
 */
const props = withDefaults(defineProps<{ modelValue: string | null | undefined; spec?: string; size?: "sm" | "md"; use?: Template["for"] }>(), { use: "message" });
const doc = computed(() => props.use === "document");
const label = computed(() => (doc.value ? "文档模板" : "消息模板"));
const emit = defineEmits<{ "update:modelValue": [id: string] }>();

const lists = ref<AnswerLists | null>(null);
const picks = ref<Awaited<ReturnType<typeof profileTemplates>> | null>(null);
onMounted(() => void answerLists().then((l) => (lists.value = l)).catch(() => {}));
/** 主助手不是档案，没有自己选的模板。 */
const profile = computed(() => (props.spec === "assistant" ? "" : props.spec ?? ""));
watch(() => !!profile.value, (on) => { if (on) void profileTemplates().then((m) => (picks.value = m)).catch(() => {}); }, { immediate: true });

const find = (id: string | null | undefined) => lists.value?.templates.find((t) => t.id === id);
const fromSpec = computed(() => (profile.value ? find(picks.value?.get(profile.value)?.[doc.value ? "docTemplate" : "template"]) : undefined));
/** 没选时会按哪一份；档案的清单读不到（没有这个权限）就说不准，不写名字。 */
const usual = computed(() => (doc.value ? undefined : find(lists.value?.defaultTemplate)));
const fallback = computed(() => (profile.value && !picks.value ? undefined : fromSpec.value ?? usual.value));
const unset = computed(() => {
  if (doc.value) return "不指定";
  return fallback.value ? `按默认（${fallback.value.name}）` : "按默认";
});
const fallbackHint = computed(() => {
  if (doc.value) return fromSpec.value ? `档案 ${profile.value} 选的是“${fromSpec.value.name}”，按它写` : profile.value ? `档案 ${profile.value} 选了就按它的` : undefined;
  if (fromSpec.value) return `档案 ${profile.value} 选的是这一份`;
  if (!profile.value) return "都没选时用这一份";
  return picks.value ? `档案 ${profile.value} 没选，用默认的` : `档案 ${profile.value} 选了就按它的，没选按“${usual.value?.name ?? ""}”`;
});
const options = computed(() => {
  const list = templatesFor(lists.value?.templates ?? [], props.use, props.modelValue).map((t) => ({ value: t.id, label: t.name, hint: t.description }));
  const gone = lists.value && props.modelValue && !find(props.modelValue);
  return [
    { value: "", label: unset.value, hint: fallbackHint.value },
    ...list,
    ...(gone ? [{ value: props.modelValue!, label: `${props.modelValue}（已经删掉了）`, hint: doc.value ? "现在按没选算，换一份或选“不指定”" : "现在按默认的写，换一份或选“按默认”" }] : []),
  ];
});
const now = computed(() => (props.modelValue && find(props.modelValue)) || fallback.value);
</script>

<template>
  <div class="template-select">
    <UiSelect :model-value="modelValue ?? ''" :size="size" width="100%" :options="options" :disabled="!lists" :aria-label="label" @change="(v) => emit('update:modelValue', v as string)" />
    <p v-if="doc" class="hint muted small">写飞书文档、工作文件时按这份写。<template v-if="!modelValue && fromSpec">档案 {{ profile }} 选的是“{{ fromSpec.name }}”。</template><router-link v-if="hasPerm('agents.manage')" :to="{ path: '/agents', query: { tab: 'answers', kind: 'templates', ...(now ? { id: now.id } : { new: '1', for: 'document' }) } }">{{ now ? "看全文" : "新建文档模板" }}</router-link></p>
    <p v-else-if="now" class="hint muted small">第一句写{{ now.first }}<template v-if="now.limits.body">；整条一般 {{ now.limits.body }} 字以内</template>。<router-link v-if="hasPerm('agents.manage')" :to="{ path: '/agents', query: { tab: 'answers', kind: 'templates', id: now.id } }">看全文</router-link></p>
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

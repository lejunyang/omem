<script setup lang="ts">
import { computed, ref } from "vue";
import { post } from "../../../api";
import { toast } from "../../../store";
import MemberRuleFields from "./MemberRuleFields.vue";
import RuleFirings from "./RuleFirings.vue";
import RuleReplay from "./RuleReplay.vue";
import RuleTrial from "./RuleTrial.vue";
import type { Rule } from "../lib/rule-model";
import type { OwnRule, OwnRules } from "../lib/own-rule";

/** 自己的一条规则：为什么没在触发、怎么触发和做什么、拿最近的群消息试、最近触发过什么。 */
const props = defineProps<{ own: OwnRules; dirty: boolean }>();
const form = defineModel<Rule>({ required: true });
const saved = computed(() => props.own.rules.find((r): r is OwnRule => r.id === form.value.id));
const chat = ref<string | null>(null);
const chats = computed(() => [{ value: null as string | null, label: "我和机器人都在的群" }, ...props.own.options.chats.map((c) => ({ value: c.id as string | null, label: c.name }))]);
const drafting = ref(false);
async function draft() {
  drafting.value = true;
  const before = form.value;
  try {
    const { name, trigger, conditions, judge, actions } = before;
    const r = await post<{ rule?: Rule; error?: string }>("/api/rules/personal/draft", { description: before.description, ...(before.id ? { current: { name, trigger, conditions, judge, actions } } : {}) });
    if (form.value !== before) return;
    if (!r.rule) return toast(r.error ?? "没能生成", "error");
    form.value = { ...before, ...r.rule, id: before.id, enabled: before.enabled, name: before.name || r.rule.name };
    toast("已按说明生成，核对后保存", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    drafting.value = false;
  }
}
const candidate = computed(() => ({ name: form.value.name || "对比", description: form.value.description || "对比", trigger: form.value.trigger, conditions: form.value.conditions, judge: form.value.judge, judgeWith: form.value.judgeWith, actions: form.value.actions }));
</script>

<template>
  <p v-if="saved?.stopped" class="stopped small" role="status">{{ saved.stopped }}，这条规则现在不触发。{{ own.edit ? "" : "要接着用，请实例主人给你“管自己的规则”；不要了可以删掉。" }}</p>
  <div class="fields" :inert="!own.edit || undefined">
    <MemberRuleFields v-model="form" :own="own.options" :ai="own.ai" :drafting="drafting" @draft="draft" />
  </div>
  <RuleTrial v-if="own.edit && form.trigger.event === 'message'" v-model:chat="chat" :rule="form" path="/api/rules/personal/test" :chats="chats">
    <RuleReplay v-if="saved && dirty" :rule-id="saved.id" :rule="candidate" path="/api/rules/personal/replay" :chat-id="chat" />
  </RuleTrial>
  <RuleFirings v-if="saved" :firings="saved.firings" :hits="saved.hits ?? 0" />
</template>

<style scoped>
.fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.stopped {
  margin: 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--warn-soft);
  overflow-wrap: anywhere;
}
</style>

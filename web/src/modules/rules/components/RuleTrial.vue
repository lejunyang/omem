<script setup lang="ts">
import { ref } from "vue";
import { post } from "../../../api";
import { fmtTime, toast } from "../../../store";
import RichText from "../../../ui/RichText.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { Rule, TestResult } from "../lib/rule-model";

/** 拿最近的消息（会议规则拿最近的会议）试一条规则，只看不做。`path`：共享规则和自己的规则各有一个接口。 */
const props = defineProps<{ rule: Rule; path: string; chats: { value: string | null; label: string }[] }>();
const chat = defineModel<string | null>("chat", { required: true });
const meeting = () => props.rule.trigger.event === "meeting";
const ai = ref(false);
const busy = ref(false);
const result = ref<TestResult | null>(null);
async function run() {
  busy.value = true;
  try {
    const { name, description, trigger, conditions, judge, judgeWith, actions } = props.rule;
    result.value = await post<TestResult>(props.path, { rule: { name: name || "试运行", description: description || "试运行", trigger, conditions, judge, judgeWith, actions }, chatId: chat.value ?? undefined, ai: ai.value });
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="block">
    <div class="block-head"><h3>{{ meeting() ? "用最近的会议试一试" : "用最近的消息试一试" }}</h3><span class="muted small">{{ meeting() ? "只看不做：omem 记下的你最近加入的会议里哪些会命中" : "只看不做：最近三天采集到的消息里哪些会命中" }}</span></div>
    <div class="row wrap">
      <UiSelect v-if="!meeting()" v-model="chat" size="sm" width="220px" :options="chats" :search-at="8" aria-label="会话" />
      <UiCheckbox v-if="rule.judge !== 'code'" v-model="ai" size="sm">请模型判断（抽样 5 条）</UiCheckbox>
      <button class="btn sm" :disabled="busy" @click="run">{{ busy ? "试运行中…" : "试一试" }}</button>
    </div>
    <template v-if="result">
      <p class="muted small">看了 {{ result.checked }} 条，命中 {{ result.matches.length }} 条。{{ result.note }}</p>
      <div v-for="m in result.matches" :key="m.messageId" class="hit small">
        <div class="row"><strong class="ellipsis">{{ m.chat }}</strong><span class="muted">· {{ m.sender }} · {{ fmtTime(m.at) }}</span></div>
        <div class="clamp">{{ m.text }}</div>
        <div class="muted">{{ m.by === "code" ? "条件" : "模型" }}：<RichText :text="m.reason" /></div>
        <div v-if="m.action">入会方式：{{ m.action }}</div>
      </div>
    </template>
    <slot />
  </section>
</template>

<style scoped src="../styles/rules.css"></style>

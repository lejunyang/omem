<script setup lang="ts">
import type { SendState } from "./pick/use-clip-send";

// 发送以后底部那一条：正在发、失败、记进演示、存成材料、问 omem（等回答 → 回答的前 600 字）。
// 「选择」「诊断」两页共用（use-clip-send.ts）。clear 由页面决定清什么（输入框、去掉的条目），这里只负责发出事件。
const props = withDefaults(defineProps<{ state: SendState; clearLabel?: string }>(), { clearLabel: "清空输入框" });
const emit = defineEmits<{ clear: [] }>();
</script>

<template>
  <div class="send-result" :class="`is-${props.state.phase}`" role="status" data-testid="send-result">
    <template v-if="props.state.phase === 'sending'">{{ props.state.mode === "demo" ? "正在记进演示…" : props.state.mode === "ask" ? "正在发给 omem…" : "正在保存为材料…" }}</template>
    <template v-else-if="props.state.phase === 'error'">发送失败：{{ props.state.message }}</template>
    <template v-else-if="props.state.mode === 'demo'">
      <span>已记进演示「{{ props.state.goal }}」，结束时一起整理。</span>
      <a v-if="props.state.link" :href="props.state.link" target="_blank" rel="noreferrer">看演示的对话</a>
      <button class="ui-link is-muted" type="button" @click="emit('clear')">{{ props.clearLabel }}</button>
    </template>
    <template v-else-if="props.state.mode === 'source'">
      <span>已保存为材料，omem 会接着整理。</span>
      <a v-if="props.state.link" :href="props.state.link" target="_blank" rel="noreferrer">在 omem 中查看</a>
      <button class="ui-link is-muted" type="button" @click="emit('clear')">{{ props.clearLabel }}</button>
    </template>
    <template v-else>
      <span>{{ props.state.waiting ? "已发送，等助手回答…" : props.state.reply ? "助手的回答：" : "已发送，回答会出现在 omem 的对话里。" }}</span>
      <p v-if="props.state.reply" class="send-reply">{{ props.state.reply.length > 600 ? `${props.state.reply.slice(0, 600)}…` : props.state.reply }}</p>
      <a v-if="props.state.link" :href="props.state.link" target="_blank" rel="noreferrer">在 omem 中继续</a>
      <button class="ui-link is-muted" type="button" @click="emit('clear')">{{ props.clearLabel }}</button>
    </template>
  </div>
</template>

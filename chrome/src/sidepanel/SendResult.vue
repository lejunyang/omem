<script setup lang="ts">
import type { SendState } from "./pick/use-clip-send";
import { watch } from "vue";
import { useConversation } from "./conversation/use-conversation";

// 底部只显示发送结果，完整对话在侧边栏内打开。
// 「选择」「诊断」两页共用（use-clip-send.ts）。clear 由页面决定清什么（输入框、去掉的条目），这里只负责发出事件。
const props = withDefaults(defineProps<{ state: SendState; clearLabel?: string }>(), { clearLabel: "清空输入框" });
const emit = defineEmits<{ clear: [] }>();
const chat = useConversation();
watch(() => props.state, state => {
  if (state.phase === "done" && state.mode === "ask") chat.open(state);
}, { immediate: true });
</script>

<template>
  <div class="send-result" :class="`is-${props.state.phase}`" role="status" data-testid="send-result">
    <template v-if="props.state.phase === 'sending'">{{ props.state.mode === "demo" ? "正在记进演示…" : props.state.mode === "ask" ? "正在发给 omem…" : "正在保存为材料…" }}</template>
    <template v-else-if="props.state.phase === 'error'">
      <span>发送失败：{{ props.state.message }}</span>
      <button v-if="props.state.keepUnseen" class="ui-link" type="button" title="放在你的个人空间，只有你能看；插件恢复后看过再放到你选的空间" @click="props.state.keepUnseen()">不等了，先存成仅私下</button>
    </template>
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
      <button class="ui-link" type="button" data-testid="conversation-open" @click="chat.open(props.state)">查看对话</button>
      <a v-if="props.state.link" :href="props.state.link" target="_blank" rel="noreferrer">在 omem 中打开</a>
      <button class="ui-link is-muted" type="button" @click="emit('clear')">{{ props.clearLabel }}</button>
    </template>
  </div>
</template>

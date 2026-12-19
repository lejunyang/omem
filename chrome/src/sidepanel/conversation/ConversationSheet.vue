<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import UiSheet from "../../shared/ui/UiSheet.vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiTextarea from "../../shared/ui/controls/UiTextarea.vue";
import UiSkeleton from "../../shared/ui/feedback/UiSkeleton.vue";
import ConversationMessage from "./ConversationMessage.vue";
import { useConversation } from "./use-conversation.ts";

const chat = useConversation();
const { current, link, messages, loading, ready, sending, draft, waiting, notice } = chat;
const list = ref<HTMLElement>();

// 长回答从第一行看。收到进展时，已经往上翻的读者不会被拉回底部。
watch(() => messages.value.at(-1)?.id, async (id, previous) => {
  const area = list.value;
  if (!area || !id) return;
  if (previous && area.scrollHeight - area.scrollTop - area.clientHeight > 60 && messages.value.at(-1)?.role !== "user") return;
  await nextTick();
  const last = area.querySelector("article:last-of-type");
  if (last) area.scrollTop = Math.min(area.scrollHeight - area.clientHeight, (last as HTMLElement).offsetTop);
});
</script>

<template>
  <UiSheet :open="!!current" title="与 omem 对话" testid="conversation-sheet" @close="chat.close">
    <div ref="list" class="side-scroll thread-list" role="log" aria-label="对话消息">
      <UiSkeleton v-if="!ready && loading" kind="row" :count="3" label="正在读取对话" />
      <p v-else-if="ready && !messages.length && !waiting" class="ui-hint">这段对话还没有消息。</p>
      <ConversationMessage v-for="message in messages" :key="message.id" v-memo="[message.text, message.role, message.meta?.interim]" :message="message" />
      <p v-if="notice" class="thread-notice" role="status">{{ notice }}</p>
      <p v-else-if="waiting" class="ui-hint" role="status">助手正在处理…</p>
    </div>
    <footer class="side-foot">
      <UiTextarea v-model="draft" :rows="2" placeholder="继续追问…（Ctrl / ⌘ + Enter 发送）" aria-label="追问" data-testid="conversation-draft" :disabled="sending" @submit="chat.followUp" />
      <div class="composer-actions">
        <UiButton variant="ghost" size="sm" icon="refresh" :disabled="sending || loading" @click="chat.refresh">刷新</UiButton>
        <a v-if="link" :href="link" target="_blank" rel="noreferrer">在 omem 中打开</a>
        <span class="ui-grow" />
        <UiButton variant="primary" size="sm" :busy="sending" :disabled="!ready || !draft.trim() || waiting" data-testid="conversation-send" @click="chat.followUp">发送</UiButton>
      </div>
    </footer>
  </UiSheet>
</template>

<style>
.ui-sheet:has(> .thread-list) {
  grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr);
  height: 100%;
  padding: 8px 0 0;
  overflow: hidden;
}
.thread-list {
  position: relative;
  padding: 12px;
  gap: 16px;
  border-top: 1px solid var(--line);
  font-size: 13.5px;
}
.thread-notice {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>

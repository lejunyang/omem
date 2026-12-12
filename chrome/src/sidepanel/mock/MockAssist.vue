<script setup lang="ts">
import { reactive } from "vue";
import UiButton from "../../shared/ui/controls/UiButton.vue";
import UiDiff from "../../shared/ui/UiDiff.vue";
import UiIcon from "../../shared/ui/icons/UiIcon.vue";
import UiNotice from "../../shared/ui/feedback/UiNotice.vue";
import type { AssistTurn, MockAssistContext, ProposalView } from "./use-mock-assist";

// “和助手说”的对话区（稿子 side-mock-400-proposal）：本人说的话靠右的气泡、助手的回答靠左（长了先收起 8 行）、
// 等待时一行“助手在看…”、助手交回的改动卡（标题、依据、差异块，三个动作）。记录以 omem 为准，
// 读不到 omem 时显示上次的缓存并在顶上标一句。输入框在页面底部（MockPanel.vue），这里只画记录。

const props = defineProps<{ assist: MockAssistContext; trialId: string | null; link: string | null }>();
const emit = defineEmits<{ restore: [] }>();
/** 展开了的助手回答（按在列表里的位置） */
const opened = reactive(new Set<number>());

function trying(item: ProposalView): boolean {
  return props.trialId === item.setId;
}
/** 助手的回答超过这么多字或这么多行才给「展开」 */
function long(turn: AssistTurn): boolean {
  return turn.text.length > 280 || turn.text.split("\n").length > 8;
}
function toggle(index: number): void {
  if (opened.has(index)) opened.delete(index);
  else opened.add(index);
}
</script>

<template>
  <section class="mk-assist" aria-label="和助手说" data-testid="mock-assist">
    <div class="side-ph">
      <h2>和助手说</h2>
      <span class="ui-grow" />
      <a v-if="link" class="ui-link mk-assist-link" :href="link" target="_blank" rel="noopener">在 omem 里看</a>
      <button type="button" class="ui-link mk-new" data-testid="mock-assist-new" @click="assist.reset()">新对话</button>
    </div>
    <template v-if="assist.current.value">
      <p v-if="assist.current.value.history === 'offline' && assist.current.value.turns.length" class="mk-note mk-offline" role="status" data-testid="mock-assist-offline">
        <UiIcon name="clock" size="xs" />离线，显示的是上次的记录
      </p>
      <p v-if="!assist.current.value.turns.length && !assist.current.value.proposals.length" class="mk-assist-empty">
        说要什么数据，助手照接口代码和这一页的真实请求写成变体或场景，先给你看改动，你点了才算。
      </p>
      <template v-for="(turn, index) in assist.current.value.turns" :key="index">
        <p v-if="turn.role === 'me'" class="mk-bubble" data-testid="mock-assist-mine">{{ turn.text }}</p>
        <div v-else-if="turn.role === 'assistant'" class="mk-reply" :class="{ 'is-clamped': long(turn) && !opened.has(index) }" data-testid="mock-assist-reply">
          <p class="mk-reply-text">{{ turn.text }}</p>
          <button v-if="long(turn)" type="button" class="ui-link mk-reply-more" :aria-expanded="opened.has(index)" @click="toggle(index)">{{ opened.has(index) ? "收起" : "展开" }}</button>
        </div>
        <p v-else-if="turn.kind === 'browser'" class="mk-note mk-quiet" role="status" data-testid="mock-assist-browser">{{ turn.text }}</p>
        <p v-else class="mk-note" :class="`is-${turn.tone ?? 'default'}`" role="status">{{ turn.text }}</p>
      </template>
      <p v-if="assist.waitingShown.value" class="mk-waiting" role="status" data-testid="mock-assist-waiting">
        <span class="mk-waiting-dots" aria-hidden="true"><i /><i /><i /></span>助手在看接口代码和这一页的请求，写好了会在这里给你看改动
      </p>

      <article
        v-for="item in assist.current.value.proposals"
        :key="item.id"
        class="mk-proposal"
        :class="{ 'is-trying': trying(item) }"
        data-testid="mock-proposal"
      >
        <template v-for="(card, index) in item.cards" :key="index">
          <h3><UiIcon name="spark" size="sm" />{{ card.title }}</h3>
          <p v-if="card.evidence" class="mk-evidence" :title="card.reason"><UiIcon name="link" size="xs" /><span>{{ card.evidence }}</span></p>
          <UiDiff v-if="card.lines.length" :lines="card.lines">
            <template #head><span class="ui-ellipsis mk-mono">{{ card.head }}</span></template>
          </UiDiff>
        </template>
        <UiNotice v-if="trying(item)" tone="accent" :live="false" data-testid="mock-trial-notice">
          正在这个标签页试用这份改动（刷新页面也保留）。不满意就接着说，或者还原。
        </UiNotice>
        <UiNotice v-if="item.conflict" tone="warn" data-testid="mock-proposal-conflict">
          {{ item.conflict }}
          <template #actions><UiButton size="xs" data-testid="mock-proposal-redo" :busy="assist.sending.value" @click="assist.redo(item)">重新套一次</UiButton></template>
        </UiNotice>
        <UiNotice v-if="item.error" tone="danger">{{ item.error }}</UiNotice>
        <div class="mk-proposal-acts">
          <UiButton v-if="trying(item)" size="sm" data-testid="mock-proposal-restore" @click="emit('restore')">还原</UiButton>
          <UiButton v-else size="sm" variant="accent" :busy="item.busy === 'try'" data-testid="mock-proposal-try" @click="assist.act(item, 'try')">在这个标签页试试</UiButton>
          <UiButton size="sm" :busy="item.busy === 'accept'" data-testid="mock-proposal-accept" @click="assist.act(item, 'accept')">存下来</UiButton>
          <UiButton size="sm" variant="ghost" :busy="item.busy === 'reject'" data-testid="mock-proposal-reject" @click="assist.act(item, 'reject')">不要</UiButton>
        </div>
      </article>
    </template>
  </section>
</template>

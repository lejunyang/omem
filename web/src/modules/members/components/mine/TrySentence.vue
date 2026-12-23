<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../../api";
import Skeleton from "../../../../ui/Skeleton.vue";
import { percent, type Condition } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";

/** 存之前拿最近几条消息问一次模型（POST /api/lark/my-capture/try-sentence）：写明发给谁，点了才发，什么都不存。 */
const props = defineProps<{ conditions: Condition; ready: boolean }>();
type Message = { chat: string; sender: string; text: string; applies: boolean | null; sure: number };
const { info } = useMyMaterial();
const now = computed(() => info.value!.judge.now);
const list = ref<Message[] | null>(null), asking = ref(false), failed = ref("");
watch(() => JSON.stringify(props.conditions), () => { [list.value, failed.value] = [null, ""]; });
const groups = computed(() => [...new Set((list.value ?? []).map((m) => m.chat))].map((chat) => ({ chat, messages: list.value!.filter((m) => m.chat === chat) })));
async function ask() {
  asking.value = true;
  try {
    list.value = (await post<{ messages: Message[] }>("/api/lark/my-capture/try-sentence", { conditions: props.conditions })).messages;
    failed.value = "";
  } catch (e) {
    failed.value = (e as Error).message;
  }
  asking.value = false;
}
const verdict = (m: Message) => (m.applies === null ? `没把握 ${percent(m.sure)}` : `${m.applies ? "算" : "不算"} ${percent(m.sure)}`);
</script>

<template>
  <div class="sentence">
    <p class="small note">点了才发：从最近三个对得上的会话里各取几条，最多 20 条，发到 {{ now.goes.join("、") || "决策模型（还没设）" }}。只试这一次，不存。</p>
    <div><button type="button" class="btn sm" :disabled="asking || !ready || !now.ready" @click="ask">{{ asking ? "正在问…" : list ? "再问一次" : "拿最近几条问一次模型" }}</button><span v-if="!now.ready" class="small warn-text off">这个模型现在用不了</span></div>
    <Skeleton v-if="asking && !list" variant="lines" :rows="4" />
    <p v-else-if="failed" class="small warn-text note">没问成：{{ failed }}</p>
    <div v-else-if="list" class="tried" role="status">
      <p v-if="!list.length" class="small muted note">最近七天的会话里没有要它判断的消息。</p>
      <div v-for="g in groups" :key="g.chat">
        <strong class="small">{{ g.chat }}</strong>
        <ul><li v-for="(m, i) in g.messages" :key="i"><span class="badge" :class="{ warn: m.applies === null, accent: m.applies }">{{ verdict(m) }}</span><span class="said" :title="m.text"><b>{{ m.sender }}</b> {{ m.text }}</span></li></ul>
      </div>
      <p v-if="list.length" class="small muted note">“算”的照这条规则办。没把握的不硬判：先按没有这条规则收下，在“记录”里标出来让你定。</p>
    </div>
  </div>
</template>

<style scoped>
.sentence { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; min-width: 0; }
.note { margin: 0; overflow-wrap: anywhere; }
.off { margin-left: 8px; }
.tried { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 10px 12px; border-radius: 8px; background: var(--sunken); }
.tried ul { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; margin: 5px 0 0; padding: 0; list-style: none; }
.tried li { display: grid; grid-template-columns: 88px minmax(0, 1fr); align-items: start; gap: 8px; font-size: 13px; line-height: 1.5; }
.tried .badge { justify-self: start; white-space: nowrap; }
.said { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow-wrap: anywhere; }
.said b { font-weight: 550; }
</style>

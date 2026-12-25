<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../api";
import { fmtTime, toast } from "../../../store";
import RichText from "../../../ui/RichText.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

/**
 * 和已保存的版本对比（`path`：`POST /api/rules/replay`，自己的规则是 `/api/rules/personal/replay`；src/loops/rules/engine.ts `replayRule`）：同一批最近的消息分别按
 * 已保存的规则和没保存的草稿判一遍，列出只有旧版命中、只有新版命中、都命中但原因或动作变了、没判的。
 * 只看不做；只在点按钮时跑，保存时不跑。草稿一改，上一次的结果就不算数了，清掉。
 */
type Sample = { messageId: string; chat: string; sender: string; text: string; at: string; oldReason: string | null; newReason: string | null; why?: string };
type Group = { total: number; samples: Sample[] };
type Result = {
  checked: number; compared: number; oldHits: number; newHits: number; actionsChanged: boolean;
  oldOnly: Group; newOnly: Group; changed: Group; unjudged: Group; note: string;
};
const props = defineProps<{ ruleId: string; rule: Record<string, unknown>; path: string; chatId: string | null }>();

const ai = ref(false);
const busy = ref(false);
const result = ref<Result | null>(null);
let seq = 0;
watch(() => [props.ruleId, JSON.stringify(props.rule), props.chatId], () => {
  seq++;
  result.value = null;
  busy.value = false;
});
async function run() {
  const request = ++seq;
  busy.value = true;
  try {
    const r = await post<Result>(props.path, { oldRule: props.ruleId, rule: props.rule, ...(props.chatId ? { chatId: props.chatId } : {}), ai: ai.value });
    if (request === seq) result.value = r;
  } catch (e) {
    if (request === seq) toast((e as Error).message, "error");
  } finally {
    if (request === seq) busy.value = false;
  }
}
const GROUPS = [
  { key: "oldOnly", label: "只有已保存的版本命中" },
  { key: "newOnly", label: "只有改后的版本命中" },
  { key: "changed", label: "两版都命中，原因或动作变了" },
  { key: "unjudged", label: "没判出来的" },
] as const;
const groups = computed(() => (result.value ? GROUPS.map((g) => ({ ...g, ...result.value![g.key] })).filter((g) => g.total) : []));
</script>

<template>
  <div class="replay">
    <div class="row wrap">
      <strong class="small">和已保存的版本对比</strong>
      <span class="spacer" />
      <UiCheckbox v-model="ai" size="sm">抽几条请模型判断</UiCheckbox>
      <button class="btn sm" type="button" :disabled="busy" @click="run">{{ busy ? "对比中…" : "对比" }}</button>
    </div>
    <p class="muted small">用上面选的会话里最近的消息，分别按已保存的版本和现在的改动判一遍，只看不做。{{ ai ? "请模型判断时最多抽 5 条消息，两版合计最多 10 次判断。" : "不请模型时，要模型判断的消息算作没判出来。" }}</p>
    <template v-if="result">
      <p v-if="result.note" class="small note">{{ result.note }}</p>
      <template v-else>
        <p class="small">
          看了 {{ result.checked }} 条，两版都判出来的 {{ result.compared }} 条：已保存的版本命中 {{ result.oldHits }} 条，改后的命中 {{ result.newHits }} 条。<template v-if="result.actionsChanged">动作改了，两版都命中的都算“变了”。</template>
        </p>
        <p v-if="!groups.length" class="muted small">{{ result.checked ? "两版的结果一样。" : "最近没有能用来对比的消息。" }}</p>
        <details v-for="g in groups" :key="g.key" class="group">
          <summary class="small">{{ g.label }} · {{ g.total }} 条<span v-if="g.total > g.samples.length" class="muted">（列最近 {{ g.samples.length }} 条）</span></summary>
          <div v-for="s in g.samples" :key="s.messageId" class="hit small">
            <div class="row"><strong class="ellipsis">{{ s.chat }}</strong><span class="muted">· {{ s.sender }} · {{ fmtTime(s.at) }}</span></div>
            <div class="clamp">{{ s.text }}</div>
            <div v-if="s.oldReason" class="muted">已保存的：<RichText :text="s.oldReason" /></div>
            <div v-if="s.newReason" class="muted">改后的：<RichText :text="s.newReason" /></div>
            <div v-if="s.why" class="muted">没判：{{ s.why }}</div>
          </div>
        </details>
      </template>
    </template>
  </div>
</template>

<style scoped>
.replay {
  display: grid;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px dashed var(--line);
  min-width: 0;
}
.replay p {
  margin: 0;
}
.note {
  color: var(--warn);
}
.group summary {
  cursor: pointer;
}
.group[open] summary {
  margin-bottom: 4px;
}
.hit {
  display: grid;
  gap: 2px;
  padding: 6px 0 6px 10px;
  border-left: 2px solid var(--line);
  min-width: 0;
}
.hit > * {
  min-width: 0;
  overflow-wrap: anywhere;
}
.ellipsis {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>

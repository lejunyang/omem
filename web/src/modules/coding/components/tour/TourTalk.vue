<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import Markdown from "../../../../ui/Markdown.vue";
import type { NotesChange, TourItem, TourQuestion } from "../../lib/tour";

/**
 * Under one piece of code in the tour (or under the whole of it): what the reader asked here with the
 * answers, what they noted to change or to ask the author, and the one line to write the next of these.
 */
const props = defineProps<{ pieceKey?: string; read?: boolean; asks: string[]; questions: TourQuestion[]; items: TourItem[]; author: string; space?: string; busy: boolean; /** What the tour says could be written shorter here: ready to be noted. */ hint?: string }>();
const emit = defineEmits<{ change: [NotesChange]; ask: [text: string, key?: string] }>();
type Mode = "question" | "fix" | "ask";
const MODE: Record<Mode, { hint: string; go: string }> = {
  question: { hint: "想问什么？", go: "提问" }, fix: { hint: "这里要怎么改？", go: "记下" }, ask: { hint: "想问作者什么？", go: "记下" },
};
const mode = ref<Mode | null>(null);
const text = ref("");
const box = ref<HTMLTextAreaElement | null>(null);
function write(m: Mode, start = "") {
  if (mode.value === m && !start) return void (mode.value = null);
  mode.value = m;
  text.value = start;
  void nextTick(() => box.value?.focus());
}
function send() {
  const t = text.value.trim(), m = mode.value;
  if (!t || !m || props.busy) return;
  if (m === "question") emit("ask", t, props.pieceKey);
  else emit("change", { do: "add", kind: m, text: t, ...(props.pieceKey ? { key: props.pieceKey } : {}) });
  text.value = "";
  mode.value = null;
}
const fresh = computed(() => props.asks.filter((a) => !props.questions.some((q) => q.text === a)));
const open = ref<Record<string, boolean>>({});
/** The last answer is open; earlier ones fold once the next is asked, unless they stay with the explanation. */
const shown = (q: TourQuestion, i: number) => open.value[q.id] ?? (q.kept || i === props.questions.length - 1);
const toggle = (q: TourQuestion, i: number) => (open.value = { ...open.value, [q.id]: !shown(q, i) });
</script>

<template>
  <div class="talk">
    <div v-for="(q, i) in questions" :key="q.id" class="qa" :class="{ kept: q.kept }">
      <button type="button" class="q" :aria-expanded="shown(q, i)" @click="toggle(q, i)"><Icon name="chat" :size="14" /><span>{{ q.text }}</span><span v-if="q.kept" class="badge accent">留在讲解里</span></button>
      <template v-if="shown(q, i)">
        <p v-if="q.answer.state === 'waiting'" class="muted small" role="status">正在回答，可以先往下看。</p>
        <p v-else-if="q.answer.state === 'failed'" class="small fail">{{ q.answer.text }}</p>
        <Markdown v-else compact :source="q.answer.text" :space="space" />
        <div v-if="q.answer.state === 'answered'" class="acts">
          <button class="btn ghost sm" :aria-pressed="q.kept" title="留下的问答一直展开，重写导读时会写进这段的讲解" @click="emit('change', { do: 'keep', id: q.id, on: !q.kept })">{{ q.kept ? "不留了" : "留在讲解里" }}</button>
          <button class="btn ghost sm" @click="write('fix')">记为修改点</button>
          <button class="btn ghost sm" @click="write('ask', q.text)">拿去问{{ author }}</button>
        </div>
      </template>
    </div>
    <ul v-if="items.length" class="items">
      <li v-for="x in items" :key="x.id"><span class="badge" :class="x.kind === 'fix' ? 'warn' : 'danger'">{{ x.kind === "fix" ? "要改" : `问${author}` }}</span><span class="grow">{{ x.text }}</span><span v-if="x.sent" class="muted small">已交出去</span><button v-else class="btn ghost sm icon" :aria-label="`去掉：${x.text}`" @click="emit('change', { do: 'remove', id: x.id })"><Icon name="x" :size="13" /></button></li>
    </ul>
    <div v-if="fresh.length" class="asks" aria-label="可以问的">
      <button v-for="a in fresh" :key="a" type="button" class="chip" :disabled="busy" @click="emit('ask', a, pieceKey)">{{ a }}</button>
    </div>
    <form v-if="mode" class="write" @submit.prevent="send">
      <textarea ref="box" v-model="text" class="textarea" rows="2" maxlength="4000" :placeholder="MODE[mode].hint" :aria-label="MODE[mode].hint" @keydown.esc.stop="mode = null" @keydown.enter.meta.prevent="send" @keydown.enter.ctrl.prevent="send" />
      <div class="acts"><button type="submit" class="btn primary sm" :disabled="busy || !text.trim()">{{ MODE[mode].go }}</button><button type="button" class="btn ghost sm" @click="mode = null">取消</button></div>
    </form>
    <div class="bar">
      <button v-if="pieceKey" class="btn sm" :class="{ done: read }" :aria-pressed="read" @click="emit('change', { do: 'read', key: pieceKey, on: !read })"><Icon name="check" :size="14" />{{ read ? "看懂了" : "标为看懂" }}</button>
      <button class="btn ghost sm" @click="write('question')">自己问</button>
      <button class="btn ghost sm" @click="write('fix', hint)">记修改点</button>
      <button class="btn ghost sm" @click="write('ask')">问{{ author }}</button>
    </div>
  </div>
</template>

<style scoped>
.talk { display: grid; gap: 10px; min-width: 0; padding: 12px 16px; }
.qa { display: grid; gap: 8px; min-width: 0; padding-left: 12px; border-left: 2px solid var(--line-strong); }
.qa.kept { border-color: var(--accent); }
.qa p { margin: 0; }
.q { display: flex; align-items: flex-start; gap: 8px; min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; font-size: 14px; font-weight: 600; text-align: left; cursor: pointer; }
.q span:nth-child(2) { min-width: 0; overflow-wrap: anywhere; }
.q :deep(svg) { flex: none; margin-top: 4px; color: var(--muted); }
.fail { color: var(--danger); }
.acts, .bar, .asks { display: flex; flex-wrap: wrap; gap: 6px; }
.items { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; font-size: 14px; }
.items li { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.items .badge { flex: none; margin-top: 1px; }
.grow { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-line; }
.chip { max-width: 100%; padding: 4px 12px; border: 1px solid var(--line-strong); border-radius: 999px; background: var(--panel); color: var(--accent); font: inherit; font-size: 13px; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.chip:hover { background: var(--hover); }
.chip:disabled { color: var(--muted); cursor: default; }
.write { display: grid; gap: 6px; }
.btn.done { color: var(--ok); }
</style>

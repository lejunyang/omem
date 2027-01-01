<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { post } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import Icon from "../../../../ui/Icon.vue";
import { toast } from "../../../../store";
import { clearQuotes, quotesOf, quotesText } from "../../../runs/lib/quotes";
import { commentsText, roundText, type NotesChange, type Tour, type TourItem, type TourNotes, type TourRange } from "../../lib/tour";

/**
 * The tour's last page: what has not been read, what should change, what to ask of whoever wrote it, and
 * where all of it goes. One's own delegation starts its next round from here; for a colleague's branch the
 * notes become comments to copy, and nothing is sent.
 */
const props = defineProps<{ runId: string; tour: Tour; notes: TourNotes; branchReview: boolean; canFix: boolean; author: string; name: (r: TourRange) => string; change: (c: NotesChange) => Promise<boolean> }>();
const emit = defineEmits<{ go: [step: string, key?: string]; started: [runId: string] }>();
const unread = computed(() => props.notes.pieces.filter((p) => !p.read).map((p) => {
  const i = props.tour.steps.findIndex((s) => s.id === p.step), step = props.tour.steps[i];
  return step?.segments[p.index] ? [{ ...p, no: i + 1, seg: step.segments[p.index] }] : [];
}).flat());
const due = computed(() => props.notes.items.filter((x) => !x.sent));
const fixes = computed(() => due.value.filter((x) => x.kind === "fix"));
const asks = computed(() => due.value.filter((x) => x.kind === "ask"));
const sent = computed(() => props.notes.items.length - due.value.length);
const picked = computed(() => quotesOf(props.runId, "fix"));

const editing = ref<string | null>(null);
const text = ref("");
const edit = (x: TourItem) => { editing.value = x.id; text.value = x.text; };
async function save(x: TourItem) {
  const t = text.value.trim();
  if (t && t !== x.text && !await props.change({ do: "edit", id: x.id, text: t })) return;
  editing.value = null;
}
const more = ref("");
async function add() {
  const t = more.value.trim();
  if (t && await props.change({ do: "add", kind: "fix", text: t })) more.value = "";
}

const starting = ref(false);
/** `only`: for a colleague's branch the questions stay out, they are the author's to answer. */
async function start(only?: "fix") {
  const items = only ? fixes.value : due.value;
  const words = [roundText(items, props.name), quotesText(picked.value, "本人在页面上选中、要求修改的地方：")].filter(Boolean).join("\n\n");
  if (starting.value || !words) return;
  starting.value = true;
  try {
    const r = await post<{ id: string }>(`/api/runs/${props.runId}/fix`, { findingIds: [], text: words });
    await props.change({ do: "sent", ids: items.map((x) => x.id), run: r.id });
    clearQuotes(props.runId, "fix");
    toast(only ? "已基于这个分支交办修改" : "已安排下一轮修改", "ok");
    emit("started", r.id);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    starting.value = false;
  }
}

const draft = ref(props.notes.draft ?? "");
watch(() => props.notes.draft, (d) => { if (document.activeElement?.id !== "tour-draft") draft.value = d ?? ""; });
async function compose() {
  const next = commentsText(due.value, props.name);
  if (draft.value.trim() && draft.value !== next && !await confirmDialog("按现在记下的重写草稿？", { message: "你在草稿里改过的字会被盖掉。", okText: "重写" })) return;
  if (await props.change({ do: "draft", text: next })) draft.value = next;
}
const keepDraft = () => { if (draft.value !== (props.notes.draft ?? "")) void props.change({ do: "draft", text: draft.value }); };
async function copy() {
  keepDraft();
  try {
    await navigator.clipboard.writeText(draft.value);
    toast("已复制，去合并请求里贴", "ok");
  } catch {
    // Plain HTTP pages have no clipboard.
    toast("浏览器不让复制，请在框里全选后自己复制", "error");
  }
}
</script>

<template>
  <section class="card pad sec">
    <h3>{{ unread.length ? `还有 ${unread.length} 段没标看懂` : "每一段都看懂了" }}</h3>
    <ul v-if="unread.length" class="plain"><li v-for="u in unread" :key="u.key"><button class="lnk" @click="emit('go', u.step, u.key)">第 {{ u.no }} 步 · {{ name(u.seg) }}</button><span class="muted small">{{ u.seg.what }}</span></li></ul>
  </section>

  <section v-for="g in [{ kind: 'fix' as const, title: '要改的', list: fixes, none: '还没有修改点。' }, { kind: 'ask' as const, title: `要问${author}的`, list: asks, none: '没有要问的。' }]" :key="g.kind" class="card pad sec">
    <h3>{{ g.title }} <span v-if="g.list.length" class="muted small">{{ g.list.length }} 条</span></h3>
    <p v-if="!g.list.length && !(g.kind === 'fix' && picked.length)" class="muted small">{{ g.none }}</p>
    <ul v-else class="plain">
      <li v-for="x in g.list" :key="x.id" class="item">
        <div class="grow">
          <span v-if="x.where" class="mono small muted where">{{ name(x.where) }}<template v-if="!x.key">（代码已经变了）</template></span>
          <form v-if="editing === x.id" class="write" @submit.prevent="save(x)"><textarea v-model="text" class="textarea" rows="2" maxlength="4000" aria-label="改这一条" @keydown.esc.stop="editing = null" /><div class="row"><button class="btn primary sm" type="submit">保存</button><button class="btn ghost sm" type="button" @click="editing = null">取消</button></div></form>
          <span v-else class="words">{{ x.text }}</span>
        </div>
        <template v-if="editing !== x.id"><button class="btn ghost sm" @click="edit(x)">改字</button><button class="btn ghost sm icon" :aria-label="`去掉：${x.text}`" @click="change({ do: 'remove', id: x.id })"><Icon name="x" :size="14" /></button></template>
      </li>
      <li v-if="g.kind === 'fix' && picked.length" class="muted small">另外有 {{ picked.length }} 处是选中文字加的，会一起带上。</li>
    </ul>
    <form v-if="g.kind === 'fix'" class="row" @submit.prevent="add"><input v-model="more" class="input grow" maxlength="4000" placeholder="再加一条不针对某段代码的" aria-label="再加一条修改点" /><button class="btn sm" :disabled="!more.trim()">加上</button></form>
  </section>

  <section v-if="branchReview" class="card pad sec">
    <h3>给{{ author }}的评论草稿</h3>
    <p class="muted small">把上面两组按代码位置排好，你改完自己去贴。omem 不会替你发出去。</p>
    <textarea v-if="draft || notes.draft" id="tour-draft" v-model="draft" class="textarea" rows="10" maxlength="60000" aria-label="评论草稿" @blur="keepDraft" />
    <div class="row wrap">
      <button v-if="draft" class="btn primary" @click="copy">复制草稿</button>
      <button class="btn" :class="{ primary: !draft }" :disabled="!due.length" @click="compose">{{ draft ? "按现在记下的重写" : "整理成评论草稿" }}</button>
      <button v-if="canFix && (fixes.length || picked.length)" class="btn ghost" :disabled="starting" title="让 omem 在这个分支上改“要改的”几条，要问的不带" @click="start('fix')">自己在这个分支上改</button>
    </div>
  </section>
  <section v-else class="card pad sec">
    <h3>开始下一轮修改</h3>
    <p class="muted small">{{ canFix ? "上面两组会一起交给编码 Agent：要改的照着改，要问的在说明里回答。" : "这次交办还没结束，或者不归你改。记下的都留着，结束以后再来。" }}</p>
    <div class="row"><button class="btn primary" :disabled="!canFix || starting || (!due.length && !picked.length)" @click="start()">开始下一轮修改</button></div>
  </section>
  <p v-if="sent" class="muted small">之前交出去的 {{ sent }} 条不在上面。</p>
</template>

<style scoped>
.sec { display: grid; gap: 10px; min-width: 0; }
.sec h3 { margin: 0; font-size: 15px; font-weight: 650; }
.sec p { margin: 0; }
.plain { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; font-size: 14px; }
.plain li { min-width: 0; overflow-wrap: anywhere; }
.item { display: flex; align-items: flex-start; gap: 6px; }
.grow { flex: 1; min-width: 0; }
.where { display: block; }
.words { white-space: pre-line; overflow-wrap: anywhere; }
.write { display: grid; gap: 6px; }
.row { display: flex; align-items: center; gap: 8px; }
.row.wrap { flex-wrap: wrap; }
.lnk { display: block; padding: 0; border: 0; background: none; color: var(--accent); font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.lnk:hover { text-decoration: underline; }
</style>

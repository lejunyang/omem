<script setup lang="ts">
import { capIn } from "../../../lib/caps";
import { bilingual } from "../../../lib/bilingual";
import { computed, ref, watch } from "vue";
import { get, post, onServerEvent } from "../../../api";
import { onBeforeUnmount } from "vue";
import { toast, relTime } from "../../../store";
import UiSegmented from "../../../ui/UiSegmented.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";

/**
 * Open questions of a space's pages (src/context/wiki/questions.ts): what writers were not sure of, kept out of
 * the pages. Nothing here is pushed to the owner; this list is where they come to look, answer or drop one.
 */
export type WikiQuestion = {
  id: string;
  page: string;
  pageTitle?: string;
  question: string;
  why: string;
  refs: string[];
  source: string;
  reads30: number;
  status: "lapsed" | "open" | "needs-owner" | "asked" | "answered" | "resolved" | "dropped";
  importance: number;
  note: string;
  answer: string | null;
};

const props = defineProps<{ space: string; editable: boolean; canRead: boolean }>();
const emit = defineEmits<{ close: []; open: [slug: string] }>();
const items = ref<WikiQuestion[]>([]);
type Correction = { id: string; slug: string; title: string; wrong: string; right: string; at: string; checked: number; fixed: number; status: string; sweep_run_id: string | null };
const corrections = ref<Correction[]>([]);
const resolving = ref<string | null>(null);
const loading = ref(true);
const filter = ref<"unsettled" | "lapsed">("unsettled");
let loadSeq = 0, disposed = false;
const drafts = ref<Record<string, string>>({});
/** The question whose answer box is open: the list is long, so each shows one only when asked for. */
const answering = ref<string | null>(null);
const STATUS: Record<WikiQuestion["status"], string> = { open: "还没查", "needs-owner": "查过，材料里没有", asked: "查过，材料里没有", answered: "正在写回页面", resolved: "已解决", dropped: "不用管", lapsed: "已过期" };
const answerable = (q: WikiQuestion) => q.status === "open" || q.status === "needs-owner" || q.status === "asked";

async function load() {
  if (disposed) return;
  const seq = ++loadSeq;
  const space = props.space, status = filter.value;
  loading.value = true;
  items.value = [];
  corrections.value = [];
  try {
    const [r, recent] = await Promise.all([
      get<{ questions: WikiQuestion[]; resolving: string | null }>(`/api/wiki/${space}/questions?status=${status}`),
      get<Correction[]>(`/api/wiki/${space}/corrections`),
    ]);
    if (seq !== loadSeq || space !== props.space || status !== filter.value) return;
    items.value = r.questions;
    corrections.value = recent;
    resolving.value = r.resolving;
  } catch (e) {
    if (seq === loadSeq) toast((e as Error).message, "error");
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}
watch([() => props.space, filter], load, { immediate: true });
let reload: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "run" && !reload) reload = setTimeout(() => { reload = undefined; void load(); }, 2000);
});
onBeforeUnmount(() => { disposed = true; off(); clearTimeout(reload); ++loadSeq; });

const groups = computed(() => {
  const by = new Map<string, WikiQuestion[]>();
  for (const q of items.value) by.set(q.page, [...(by.get(q.page) ?? []), q]);
  return [...by].map(([page, list]) => ({ page, title: list[0].pageTitle ?? page, list }));
});
const counts = computed(() => ({
  owner: items.value.filter((q) => q.status === "needs-owner" || q.status === "asked").length,
  open: items.value.filter((q) => q.status === "open").length,
}));

async function answer(q: WikiQuestion) {
  const text = drafts.value[q.id]?.trim();
  if (!text) return;
  await post(`/api/wiki/${props.space}/questions/${q.id}/answer`, { answer: text });
  toast("已交给写作者写回页面");
  delete drafts.value[q.id];
  answering.value = null;
  await load();
}
async function drop(q: WikiQuestion) {
  await post(`/api/wiki/${props.space}/questions/${q.id}/drop`, {});
  await load();
}
async function reopen(q: WikiQuestion) {
  await post(`/api/wiki/${props.space}/questions/${q.id}/reopen`, {});
  await load();
}
async function resolve() {
  const r = await post<{ runId: string | null; questions: number; already?: boolean }>(`/api/wiki/${props.space}/questions/resolve`, {});
  toast(r.already ? "已经有一次在查了" : r.runId ? `让助手先查 ${r.questions} 个问题` : "没有还没人查的问题");
  await load();
}
async function recheck() {
  const r = await post<{ pages: string[]; remaining: number }>(`/api/wiki/${props.space}/recheck`, { limit: 10 });
  toast(r.pages.length ? `重新核对 ${r.pages.length} 页${r.remaining ? `，还有 ${r.remaining} 页没核对过` : ""}` : "没有没核对过的页面");
}
</script>

<template>
  <div class="modal-overlay" @mousedown.self="emit('close')">
    <div class="modal wide">
      <header class="row">
        <strong class="nowrap">未决问题</strong>
        <span class="spacer" />
        <button class="btn ghost sm icon" aria-label="关闭" @click="emit('close')"><Icon name="x" /></button>
      </header>
      <p v-if="editable" class="muted small lead">写作时拿不准、没写进页面的点。不会来问你：助手用到时再确认，你知道答案也可以直接写。</p>
      <p v-else class="muted small lead">{{ bilingual("只读，可以查看未决问题和最近的指正。", "Read-only access to questions and recent corrections.") }}</p>
      <UiSegmented v-model="filter" aria-label="问题状态" :options="[{ value: 'unsettled', label: '未决问题' }, { value: 'lapsed', label: '已过期' }]" />
      <div v-if="editable && filter === 'unsettled'" class="row wrap actions">
        <span class="small">查过、材料里没有 {{ counts.owner }} 个 · 还没查 {{ counts.open }} 个</span>
        <span class="spacer" />
        <button class="btn ghost sm" :disabled="!counts.open || !!resolving" @click="resolve"><Icon name="search" :size="14" />{{ resolving ? "助手正在查" : "让助手先查一遍（最多 20 个）" }}</button>
        <button class="btn ghost sm" title="把没核对过的页面按现在的写法要求过一遍，一次 10 页" @click="recheck"><Icon name="refresh" :size="14" />重新核对已有页面（10 页）</button>
      </div>
      <Skeleton v-if="loading" :rows="5" variant="lines" />
      <section v-if="!loading && corrections.length" class="group corrections">
        <strong>本人指正（最近 20 条）</strong>
        <div v-for="c in corrections" :key="c.id" class="q">
          <div class="row wrap"><span class="muted small">{{ relTime(c.at) }}</span><a v-if="canRead" href="#" @click.prevent="emit('open', c.slug)">{{ c.title }}</a><span v-else>{{ c.title }}</span></div>
          <div class="text">{{ c.wrong }} → {{ c.right }}</div>
          <div class="small muted">{{ c.status === 'swept' ? '排查结束' : '正在修改和排查' }} · 检查 {{ c.checked }} 页 / 已改 {{ c.fixed }} 页 <router-link v-if="c.sweep_run_id && capIn('runs.view', space)" :to="`/runs/${c.sweep_run_id}`">查看排查运行</router-link></div>
        </div>
      </section>
      <div v-if="!loading && !items.length" class="muted pad">没有未决问题。</div>
      <div v-if="!loading && items.length" class="groups">
        <section v-for="g in groups" :key="g.page" class="group">
          <a v-if="canRead" href="#" class="ptitle" @click.prevent="emit('open', g.page)">{{ g.title }}</a><strong v-else>{{ g.title }}</strong>
          <VirtualList :items="g.list" :item-key="(q: WikiQuestion) => q.id" :estimate="120"><template #default="{ item: q }"><div class="q">
            <div class="row top">
              <span class="badge" :class="q.status">{{ STATUS[q.status] }}</span>
              <span class="text">{{ q.question }}</span>
            </div>
            <div class="muted small">这页近 30 天被读到 {{ q.reads30 }} 次</div>
            <button v-if="editable && q.status === 'lapsed'" class="btn ghost sm" @click="reopen(q)">重新打开</button>
            <div v-if="q.why" class="muted small">为什么拿不准：{{ q.why }}</div>
            <div v-if="q.note" class="muted small">{{ q.note }}</div>
            <div v-if="q.refs.length" class="muted small refs">{{ q.refs.join(" ") }}</div>
            <div v-if="editable && answerable(q)" class="answer">
              <textarea v-if="answering === q.id" v-model="drafts[q.id]" class="textarea" rows="2" placeholder="写下答案，会补进这一页" />
              <div class="row">
                <button v-if="answering !== q.id" class="btn ghost sm" @click="answering = q.id">我知道答案</button>
                <button class="btn ghost sm" title="这个问题不重要，不用再查" @click="drop(q)">不用管</button>
                <span class="spacer" />
                <button v-if="answering === q.id" class="btn ghost sm" @click="answering = null">取消</button>
                <button v-if="answering === q.id" class="btn primary sm" :disabled="!drafts[q.id]?.trim()" @click="answer(q)">补进页面</button>
              </div>
            </div>
          </div></template></VirtualList>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.35);
  z-index: 55;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 8vh;
}
.modal {
  background: var(--panel);
  border-radius: 14px;
  border: 1px solid var(--line);
  box-shadow: var(--shadow-lg);
  padding: 16px 18px;
}
.wide {
  width: min(760px, calc(100vw - 24px));
  max-height: 84vh;
  overflow-y: auto;
  display: grid;
  gap: 12px;
  align-content: start;
}
@media (max-width: 600px) {
  .modal-overlay {
    padding-top: 12px;
  }
  .q .top {
    flex-direction: column;
    gap: 4px;
  }
  .q .top .badge {
    align-self: flex-start;
  }
}
.lead {
  margin: 0;
}
.actions {
  gap: 8px;
}
.nowrap {
  white-space: nowrap;
}
.groups {
  display: grid;
  gap: 18px;
}
.group {
  display: grid;
  gap: 10px;
}
.ptitle {
  justify-self: start;
  font-weight: 600;
}
.q {
  display: grid;
  gap: 4px;
  padding-left: 10px;
  border-left: 2px solid var(--line);
  min-width: 0;
}
.top {
  align-items: baseline;
  gap: 8px;
}
.text {
  min-width: 0;
  overflow-wrap: anywhere;
}
.corrections a {
  min-width: 0;
  overflow-wrap: anywhere;
}
.refs {
  font-family: var(--mono);
  overflow-wrap: anywhere;
}
.badge {
  flex: none;
}
.answer {
  display: grid;
  gap: 6px;
}
</style>

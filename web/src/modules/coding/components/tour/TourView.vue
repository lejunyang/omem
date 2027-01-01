<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, onServerResync, post } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import { fmtTime, toast } from "../../../../store";
import { editor, ideTour } from "../../lib/ide";
import { filesOf, rangeName, SKIM, WHY, type NotesChange, type TourNotes, type TourRange, type TourSkim, type TourView } from "../../lib/tour";
import TourFinish from "./TourFinish.vue";
import TourSegment from "./TourSegment.vue";
import TourTalk from "./TourTalk.vue";

/**
 * The run page's “导读” tab (docs/v2/loops/coding/code-tour.md): the background on one screen, then
 * the change a step at a time in the order it is easiest to follow, each piece of code beside what it
 * does and why, then what can be skimmed. Each piece can be asked about and marked as understood, and the
 * last page gathers what the reader noted; all of that is theirs and stays when the tour is written anew. Written only when someone presses the button. It shows the
 * change it was written for; when the code has moved on since, it says so and offers a new one.
 */
const props = defineProps<{ runId: string; rootId: string; canWrite: boolean; canFix: boolean; spaceName: (id: string) => string }>();
const emit = defineEmits<{ started: [runId: string] }>();
const data = ref<TourView | null>(null);
const failed = ref<string | null>(null);
let seq = 0;
async function load() {
  const request = ++seq;
  try {
    const r = await get<TourView>(`/api/runs/${props.runId}/tour`);
    if (request !== seq) return;
    // Back where this reader left off, here or in the editor.
    const first = !data.value;
    data.value = r;
    failed.value = null;
    if (first && r.notes?.step && order.value.includes(r.notes.step)) at.value = r.notes.step;
  } catch (e) {
    if (request === seq) failed.value = (e as Error).message;
  }
}
const at = ref("bg");
watch(() => props.rootId, () => { data.value = null; at.value = "bg"; });
const off = onServerEvent((e) => {
  if (e.type === "run" && e.runId === data.value?.running?.id) {
    if (e.status === "failed") toast("代码导读没有写完，可以再生成一次", "error");
    void load();
  } else if (e.type === "changed" && (e as { id?: string }).id === props.rootId) {
    const entity = (e as { entity?: string }).entity;
    if (entity === "code-task") void load();
    else if (entity === "code-tour") void loadNotes();
  } else if (waiting.value && ((e.type === "run" && ["done", "failed", "cancelled"].includes(e.status)) || (e.type === "conversation" && e.conversationId === notes.value?.conversationId))) void loadNotes();
});
const offResync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; off(); offResync(); });

/** Whether one comes without asking, and why not when it did not. */
const byItself = computed(() => {
  const a = data.value?.auto;
  if (!a) return null;
  if (a.always) return "评审和修改都结束以后会自己写，也可以现在就生成。";
  return a.lines === null ? `改动超过 ${a.minLines} 行或 ${a.minFiles} 个文件时，评审和修改都结束以后会自己写。也可以现在就生成。`
    : a.lines <= a.minLines && a.files! <= a.minFiles ? `这次改了 ${a.lines} 行、${a.files} 个文件，不到自动写的大小（${a.minLines} 行或 ${a.minFiles} 个文件）。` : null;
});
const asking = ref(false);
async function write() {
  if (asking.value) return;
  asking.value = true;
  try {
    await post(`/api/runs/${props.runId}/tour`, {});
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    asking.value = false;
  }
}

// ---- what this reader makes of it -------------------------------------------------------------------
const notes = computed(() => data.value?.notes ?? null);
const waiting = computed(() => !!notes.value?.questions.some((q) => q.answer.state === "waiting") || !!notes.value?.trials.some((t) => t.state === "waiting"));
let notesSeq = 0;
/** The newest answer wins: a change made here is not undone by a list asked for before it. */
async function takeNotes(request: Promise<TourNotes>): Promise<boolean> {
  const n = ++notesSeq, run = props.runId;
  try {
    const r = await request;
    if (n === notesSeq && run === props.runId && data.value) data.value = { ...data.value, notes: r };
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  }
}
const loadNotes = () => (data.value?.tour ? takeNotes(get<TourNotes>(`/api/runs/${props.runId}/tour/notes`)) : Promise.resolve(false));
const change = (c: NotesChange) => takeNotes(post<TourNotes>(`/api/runs/${props.runId}/tour/notes`, c));
const putting = ref(false);
async function question(text: string, key?: string) {
  if (putting.value) return;
  putting.value = true;
  await takeNotes(post<TourNotes>(`/api/runs/${props.runId}/tour/questions`, { text, ...(key ? { key } : {}) }));
  putting.value = false;
}
async function tryIt(key: string, full: boolean) {
  if (putting.value) return;
  putting.value = true;
  await takeNotes(post<TourNotes>(`/api/runs/${props.runId}/tour/trials`, { key, full }));
  putting.value = false;
}
async function stop(id: string) {
  try { await post(`/api/runs/${id}/cancel`); } catch (e) { toast((e as Error).message, "error"); }
  void loadNotes();
}
const author = computed(() => (data.value?.branchReview ? "作者" : "编码 Agent"));
const pieceAt = (s: string, i: number) => notes.value?.pieces.find((p) => p.step === s && p.index === i);
const readOf = (s: string) => { const list = notes.value?.pieces.filter((p) => p.step === s) ?? []; return list.length > 0 && list.every((p) => p.read); };
const readCount = computed(() => notes.value?.pieces.filter((p) => p.read).length ?? 0);
const about = (key: string | undefined) => ({ questions: notes.value?.questions.filter((q) => q.key === (key ?? null)) ?? [], items: notes.value?.items.filter((x) => !!key && x.key === key) ?? [], trials: notes.value?.trials.filter((t) => !!key && t.key === key) ?? [] });
const noted = computed(() => notes.value?.items.filter((x) => !x.sent).length ?? 0);

const tour = computed(() => data.value?.tour ?? null);
const files = computed(() => filesOf(data.value?.patches ?? []));
const multi = computed(() => new Set((data.value?.patches ?? []).map((p) => p.space)).size > 1);
const fileOf = (r: TourRange) => files.value.get(`${r.space}:${r.file}`);
const stepAt = computed(() => tour.value?.steps.findIndex((s) => s.id === at.value) ?? -1);
const step = computed(() => tour.value?.steps[stepAt.value] ?? null);
watch(tour, (t) => { if (t && !["bg", "skim", "end"].includes(at.value) && !t.steps.some((s) => s.id === at.value)) at.value = "bg"; });
const order = computed(() => ["bg", ...(tour.value?.steps.map((s) => s.id) ?? []), "skim", "end"]);
watch(() => props.runId, () => void load(), { immediate: true });
const body = ref<HTMLElement | null>(null);
async function go(id: string, key?: string) {
  at.value = id;
  if (notes.value && notes.value.step !== id) void change({ do: "step", step: id });
  await nextTick();
  (key ? document.getElementById(`tour-${key}`) ?? body.value : body.value)?.scrollIntoView({ block: "start" });
}
const move = (by: number) => go(order.value[order.value.indexOf(at.value) + by]);

const whys = computed(() => tour.value?.steps.flatMap((s) => s.segments.flatMap((g) => g.why.map((w) => ({ w, g, step: s })))) ?? []);
const counts = computed(() => (Object.keys(WHY) as (keyof typeof WHY)[]).map((k) => ({ k, n: whys.value.filter((x) => x.w.source === k).length })).filter((x) => x.n));
/** To be asked of whoever wrote it: what nobody said why, and what the reader added. */
const toAsk = computed(() => notes.value?.items.filter((x) => x.kind === "ask" && !x.sent) ?? []);
const stepOf = (key: string | null) => notes.value?.pieces.find((p) => p.key === key)?.step;
const groups = computed(() => {
  const m = new Map<TourSkim["reason"], TourSkim[]>();
  for (const s of tour.value?.skim ?? []) m.set(s.reason, [...(m.get(s.reason) ?? []), s]);
  return [...m];
});
const name = (r: TourRange) => `${multi.value ? `${props.spaceName(r.space)} · ` : ""}${rangeName(r)}${r.side ? "（删掉的）" : ""}`;
const canWriteNow = computed(() => props.canWrite && !!data.value && !data.value.why && !data.value.running);
</script>

<template>
  <section class="tour">
    <p v-if="failed" class="empty">读不到导读：{{ failed }}<button class="btn ghost sm" @click="load">再试一次</button></p>
    <Skeleton v-else-if="!data" :rows="5" />
    <template v-else>
      <p v-if="data.running" class="state" role="status"><Icon name="sparkles" :size="15" /><span>{{ data.running.status === "queued" ? "导读在排队" : "正在写导读" }}，写完会自动出现。</span><router-link :to="`/runs/${data.running.id}`" class="small">看过程</router-link></p>
      <div v-if="!tour" class="start">
        <p><strong>还没有代码导读</strong></p>
        <p class="muted">它先讲这次改动要解决什么，再按步骤讲每段代码做什么、为什么这么写，原因标明是有原话还是推测。写一份会用一次模型。</p>
        <p v-if="data.why && !data.running" class="muted">{{ data.why }}。<router-link v-if="data.mode === 'off'" to="/settings?card=set-tour">去设置</router-link></p>
        <p v-else-if="data.reviewing && canWriteNow" class="muted">评审还没结束，代码可能还会改。等结束以后再写，讲的就是最后的代码。</p>
        <p v-if="byItself && !data.running" class="muted">{{ byItself }}</p>
        <button v-if="canWriteNow" class="btn primary" :disabled="asking" @click="write">生成导读</button>
        <p v-else-if="!canWrite" class="muted">由交办的人来生成。</p>
      </div>
      <template v-else>
        <p v-if="data.stale || tour.early" class="state warn"><Icon name="alert" :size="15" /><span>{{ data.stale ? "这份导读写好以后，代码又改了。下面是它当时讲的代码。重写只动变了的段，看懂的标记和问答都留着。" : "这份导读写的时候评审还没结束，之后代码可能改过。" }}</span><button v-if="canWriteNow" class="btn sm" :disabled="asking" @click="write">按现在的代码重写</button></p>
        <div class="cols">
          <nav class="rail" aria-label="导读的步骤">
            <button type="button" :class="{ on: at === 'bg' }" :aria-current="at === 'bg' ? 'step' : undefined" @click="go('bg')"><span class="no">·</span>背景</button>
            <button v-for="(s, i) in tour.steps" :key="s.id" type="button" :class="{ on: at === s.id }" :aria-current="at === s.id ? 'step' : undefined" @click="go(s.id)"><span class="no" :class="{ read: readOf(s.id) }"><Icon v-if="readOf(s.id)" name="check" :size="14" aria-label="看懂了" /><template v-else>{{ i + 1 }}</template></span><span>{{ s.title }}</span></button>
            <button type="button" :class="{ on: at === 'skim' }" :aria-current="at === 'skim' ? 'step' : undefined" @click="go('skim')"><span class="no">·</span>可以略读</button>
            <button type="button" :class="{ on: at === 'end' }" :aria-current="at === 'end' ? 'step' : undefined" @click="go('end')"><span class="no">·</span><span>收尾<span v-if="noted" class="muted small"> {{ noted }} 条</span></span></button>
            <p v-if="notes" class="muted small prog">看懂 {{ readCount }} / {{ notes.pieces.length }} 段</p>
          </nav>
          <div ref="body" class="body">
            <template v-if="at === 'bg'">
              <section class="card pad sec" data-ask-label="导读 · 背景">
                <h3>要解决什么</h3>
                <p class="lead">{{ tour.background.problem }}</p>
                <div v-for="(w, i) in tour.background.why" :key="i" class="why"><p><span class="badge" :class="WHY[w.source].cls" :title="WHY[w.source].title">{{ WHY[w.source].text }}</span> {{ w.text }}</p><blockquote v-if="w.quote">{{ w.quote }}<cite>{{ w.label }}</cite></blockquote></div>
              </section>
              <section v-if="tour.background.compare.length" class="card pad sec">
                <h3>改动前后有什么不同</h3>
                <dl class="cmp"><template v-for="c in tour.background.compare" :key="c.what"><dt>{{ c.what }}</dt><dd><span class="muted small">以前</span>{{ c.before }}</dd><dd><span class="muted small">现在</span>{{ c.after }}</dd></template></dl>
              </section>
              <section v-if="tour.background.watch.length" class="card pad sec">
                <h3>先看这几处</h3>
                <ul class="plain"><li v-for="(w, i) in tour.background.watch" :key="i">{{ w.text }}<button v-if="w.step && tour.steps.some((s) => s.id === w.step)" class="lnk" @click="go(w.step)">第 {{ tour.steps.findIndex((s) => s.id === w.step) + 1 }} 步 →</button></li></ul>
              </section>
              <section v-if="tour.background.missing.length || toAsk.length" class="card pad sec">
                <template v-if="tour.background.missing.length"><h3>要求了，代码里没有</h3><ul class="plain"><li v-for="m in tour.background.missing" :key="m">{{ m }}</li></ul></template>
                <template v-if="toAsk.length"><h3>要问{{ author }}的</h3><ul class="plain"><li v-for="x in toAsk" :key="x.id">{{ x.text }}<button v-if="x.where && stepOf(x.key)" class="lnk" @click="go(stepOf(x.key)!, x.key!)">{{ name(x.where) }}</button></li></ul></template>
              </section>
              <section class="card pad sec">
                <h3>这份导读有多少依据</h3>
                <p class="small"><span v-for="c in counts" :key="c.k" class="count"><span class="badge" :class="WHY[c.k].cls">{{ WHY[c.k].text }}</span> {{ c.n }} 条</span></p>
                <p class="muted small">标“有记录”和“编码者自述”的，引文都逐字核对过。{{ tour.lines }} 行改动，{{ tour.covered === tour.lines ? "每一行都讲到或列在可以略读里" : `${tour.lines - tour.covered} 行没讲到，列在“可以略读”的最前面` }}。写于 {{ fmtTime(tour.at) }}。</p>
              </section>
              <section v-if="notes" class="card whole" aria-label="问整个改动">
                <TourTalk :asks="[]" :author="author" :busy="putting" v-bind="about(undefined)" @change="change" @ask="question" />
              </section>
            </template>

            <template v-else-if="step">
              <header class="sh"><h3>{{ stepAt + 1 }}. {{ step.title }}</h3><p v-if="step.about">{{ step.about }}</p><p v-if="step.tags.length" class="tags"><span v-for="t in step.tags" :key="t" class="badge">{{ t }}</span></p></header>
              <TourSegment v-for="(g, i) in step.segments" :key="`${step.id}-${i}`" :seg="g" :file="fileOf(g)" :run-id="runId" :id="`tour-${pieceAt(step.id, i)?.key ?? i}`" :read="pieceAt(step.id, i)?.read" :repo="multi ? spaceName(g.space) : undefined" :fresh="!data.stale" :ide="canWrite && pieceAt(step.id, i) ? ideTour(editor, rootId, pieceAt(step.id, i)!.key) : undefined">
                <TourTalk v-if="pieceAt(step.id, i)" :piece-key="pieceAt(step.id, i)!.key" :trial="canWrite ? pieceAt(step.id, i)!.trial : null" :read="pieceAt(step.id, i)!.read" :asks="g.ask ?? []" :author="author" :space="g.space" :busy="putting" :hint="g.shape && ['merge', 'remove'].includes(g.shape.verdict) ? g.shape.text : undefined" v-bind="about(pieceAt(step.id, i)!.key)" @change="change" @ask="question" @try="(full) => tryIt(pieceAt(step!.id, i)!.key, full)" @stop="stop" />
              </TourSegment>
            </template>

            <TourFinish v-else-if="at === 'end' && notes" :run-id="runId" :tour="tour" :notes="notes" :branch-review="data.branchReview" :can-fix="canFix" :author="author" :name="name" :change="change" @go="go" @started="(id) => emit('started', id)" />

            <template v-else>
              <section v-if="tour.missed.length" class="card pad sec missed">
                <h3>没讲到的</h3>
                <p class="muted small">写导读的 AI 漏掉了这些，要自己看。</p>
                <ul class="plain mono small"><li v-for="(r, i) in tour.missed" :key="i">{{ name(r) }}</li></ul>
              </section>
              <section v-for="[reason, list] in groups" :key="reason" class="card pad sec">
                <h3>{{ SKIM[reason] }} <span class="muted small">{{ list.length }} 处{{ ["moved", "generated", "binary"].includes(reason) ? "，由程序认出" : "" }}</span></h3>
                <ul class="plain small"><li v-for="(r, i) in list" :key="i"><span class="mono">{{ name(r) }}</span><span v-if="r.note" class="muted"> {{ r.note }}</span></li></ul>
              </section>
              <p v-if="!groups.length && !tour.missed.length" class="empty">这次改动每一段都在步骤里讲了。</p>
            </template>

            <footer class="foot">
              <button v-if="at !== 'bg'" class="btn" @click="move(-1)">上一步</button><span class="spacer" />
              <button v-if="at !== 'end'" class="btn primary" @click="move(1)">{{ at === "bg" ? "开始读" : "下一步" }}</button>
            </footer>
          </div>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.tour { display: grid; gap: 12px; min-width: 0; }
.state { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 0; padding: 9px 12px; border-radius: var(--radius); background: var(--accent-soft); font-size: 13.5px; }
.state.warn { background: var(--warn-soft); }
.state > span { flex: 1 1 200px; min-width: 0; }
.start { display: grid; gap: 8px; justify-items: start; padding: 22px 20px; border: 1px dashed var(--line-strong); border-radius: var(--radius); }
.start p { margin: 0; max-width: 62ch; }
.empty { margin: 0; padding: 14px; color: var(--muted); font-size: 13px; border: 1px dashed var(--line-strong); border-radius: var(--radius); }
.cols { display: grid; grid-template-columns: 210px minmax(0, 1fr); gap: 20px; align-items: start; }
.rail { position: sticky; top: 8px; display: grid; gap: 2px; max-height: calc(100vh - 40px); overflow: auto; }
.rail button { display: grid; grid-template-columns: 20px minmax(0, 1fr); gap: 4px; width: 100%; padding: 8px 10px; border: 0; border-radius: 8px; background: none; color: var(--ink-2); font: inherit; font-size: 13.5px; line-height: 1.5; text-align: left; cursor: pointer; }
.rail button:hover { background: var(--hover); }
.rail button.on { background: var(--panel); box-shadow: inset 0 0 0 1px var(--line-strong); color: var(--ink); font-weight: 600; }
.no { color: var(--muted); font-variant-numeric: tabular-nums; }
.no.read { color: var(--ok); }
.prog { margin: 6px 10px 0; }
.body { display: grid; gap: 14px; min-width: 0; scroll-margin-top: 12px; }
.sec { display: grid; gap: 8px; }
.sec h3, .sh h3 { margin: 0; font-size: 15px; font-weight: 650; }
.sh { display: grid; gap: 6px; }
.sh h3 { font-size: 18px; }
.sh p, .sec p { margin: 0; }
.sh > p { color: var(--ink-2); max-width: 76ch; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; }
.lead { max-width: 76ch; font-size: 15px; line-height: 1.75; }
.why { display: grid; gap: 4px; font-size: 14px; }
blockquote { margin: 0; padding-left: 10px; border-left: 2px solid var(--line-strong); color: var(--muted); font-size: 13px; white-space: pre-line; overflow-wrap: anywhere; }
cite { display: block; font-style: normal; }
.cmp { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) minmax(0, 1.4fr); gap: 0 16px; margin: 0; font-size: 14px; }
.cmp dt, .cmp dd { margin: 0; padding: 8px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.cmp dt { font-weight: 600; }
.cmp dd span { display: block; }
.plain { margin: 0; padding: 0; list-style: none; display: grid; gap: 7px; overflow-wrap: anywhere; }
.count { display: inline-block; margin-right: 14px; }
.missed { border-color: var(--warn); }
.lnk { margin-left: 8px; padding: 0; border: 0; background: none; color: var(--accent); font: inherit; font-size: 13px; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.lnk:hover { text-decoration: underline; }
.foot { display: flex; }
@media (max-width: 860px) {
  .cols { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .rail { position: static; display: flex; gap: 6px; max-height: none; overflow-x: auto; }
  .rail button { flex: none; width: auto; max-width: 220px; border: 1px solid var(--line); }
  .prog { flex: none; align-self: center; margin: 0 4px; white-space: nowrap; }
  .cmp { grid-template-columns: minmax(0, 1fr); }
  .cmp dd { padding: 0 0 8px; border: 0; }
}
</style>

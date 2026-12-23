<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent, onServerResync, post, type Run } from "../../../api";
import BarChart from "../../../ui/charts/BarChart.vue";
import ModuleSlot from "../../ModuleSlot.vue";
import FlowBoard from "../../flows/components/FlowBoard.vue";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import PluginSlots from "../../plugins/components/PluginSlots.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import SituationList from "../../situations/components/SituationList.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import WorkChange from "../components/WorkChange.vue";
import WorkLine from "../components/WorkLine.vue";
import WorkSheet from "../components/WorkSheet.vue";
import WorkWaiting, { type PendingAction, type Waiting } from "../components/WorkWaiting.vue";
import { loadWaitingProposals, mergeWaiting, type WaitingProposal } from "../../improve/lib/proposals";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { dayKey, fmt } from "../../../lib/time";
import { byMonth, dayKeyLabel, dayLabel, endedLine, ORIGIN_FILTERS, TYPE_FILTERS, type ChangeLite, type EndedLine, type ItemLite, type Line, type NextLite, type Place } from "../lib/work";
import { featureOn, moduleOn, capAnywhere, capIn, hasCap } from "../../../lib/caps";
import { fmtTime, itemKindLabel, relTime, runKindLabel, runStatusText, state, toast } from "../../../store";

/**
 * The work page, the start page (docs/v2/status.md “工作线”): what the owner is pushing on this month,
 * three ways. 按工作线: a card per line with where it stands, its last key changes ending in its next
 * steps and its work items. 按时间: every key change by day, filtered by kind and where it came from.
 * 按阶段: items moving through flows by stage (the flow board). On the right, everything waiting for the
 * owner; below, items under no line and what ran lately.
 */
type View = "lines" | "time" | "stage";
/** `routine`: for someone other than the owner, whether their own lines get the routine look, and why not (src/context/items/members/member-routine.ts). */
type Routine = { on: boolean; ready: boolean; reason: string | null };
type Overview = { lines: Line[]; loose: ItemLite[]; pending?: PendingAction[]; waiting: Waiting; places: Place[]; ended: EndedLine[]; endedMore: boolean; routine?: Routine };
type HomeBits = { runs: Run[]; study: { total: number; due: number; reviewedToday: number }; notifications: { id: string; at: string; title: string; body: string; link: string | null; unread?: boolean }[] };

const route = useRoute(), router = useRouter();
const view = computed<View>({
  // Someone else reading the owner's lines has only 按工作线.
  get: () => (state.me && state.me.role !== "owner" ? "lines" : views.some(entry => entry.value === route.query.view) ? (route.query.view as View) : "lines"),
  set: (v) => void router.replace({ path: "/", query: v === "lines" ? {} : { view: v } }),
});
const views = [{ value: "lines" as View, label: "按工作线" }, { value: "time" as View, label: "按时间" }, { value: "stage" as View, label: "按阶段" }].filter(entry => entry.value !== "stage" || featureOn("flows"));

const data = ref<Overview | null>(null), error = ref("");
const home = ref<HomeBits | null>(null);
/**
 * Someone other than the owner (src/context/items/members/member-work.ts): the same page, kept by the server to the lines
 * they may read and their own, with their own 等我的 on the right. What is the owner's alone (按时间 and
 * 按阶段 across everything, the questions the owner follows, the owner's notifications and runs) is left
 * out; what they may not do is not shown (lib/caps.ts).
 */
const shared = computed(() => !!state.me && state.me.role !== "owner");
/** May make a line of their own somewhere. */
const canMake = computed(() => capAnywhere("items.edit"));
let seq = 0;
async function load() {
  const n = ++seq;
  void loadProposals();
  try {
    const d = await get<Overview>("/api/work");
    if (n === seq) { data.value = d; error.value = ""; }
  } catch (e) {
    if (n === seq) error.value = (e as Error).message;
  }
}
/**
 * The unified proposals waiting for this person's decision (improve/lib/proposals.ts): merged with
 * `pending` by `ProposalRef(kind,id)`, so a proposal also asked as a card or listed as an item update is
 * one row and one count under 需要你处理, opening the unified detail.
 */
const proposals = ref<WaitingProposal[]>([]);
let proposalSeq = 0;
async function loadProposals() {
  const n = ++proposalSeq;
  const list = await loadWaitingProposals(get).catch(() => null);
  if (n === proposalSeq && list) proposals.value = list;
}
const waitingMerged = computed(() => (data.value ? mergeWaiting(data.value.pending ?? [], proposals.value) : null));
async function loadHome() {
  if (shared.value) return;
  home.value = await get<HomeBits>("/api/home").catch(() => home.value);
}
// “今天” as it reads for them (GET /api/work/today): the owner gets it as the morning card instead.
const today2 = ref<string | null>(null), todayOpen = ref(false);
async function loadToday() {
  if (!shared.value) return;
  today2.value = (await get<{ text: string | null }>("/api/work/today").catch(() => ({ text: null }))).text;
}
void load();
void loadHome();
void loadToday();
/** Their own lines, and whether the routine look runs on them (and why not). */
const ownLines = computed(() => (data.value?.lines ?? []).filter((l) => l.mine).length);
const routineNote = computed(() => {
  const r = data.value?.routine;
  if (!shared.value || !r || r.ready || !ownLines.value) return "";
  return r.on ? `你的线今天没有自动推进：${r.reason ?? "没有可用的 AI 账号"}` : "你的线不会每天自动整理现状和下一步；要开得由本人在 设置 → 成员 里打开";
});
/** 今天 split into its title line and the rest. */
const todayText = computed(() => {
  const t = today2.value?.trim();
  if (!t) return null;
  const [head, ...rest] = t.split(/\n\n/);
  return { title: head.replace(/\*\*/g, "").trim() || "今天", body: rest.join("\n\n").trim() };
});
/** The right column: the owner's always; someone else's only with something waiting for them. */
const rail = computed(() => !shared.value || !!waitingMerged.value?.total);

// ---- 按时间 ------------------------------------------------------------------------------------
const types = ref<string[]>([]), origins = ref<string[]>([]);
const acts = ref<{ days: { date: string; count: number }[]; items: ChangeLite[] } | null>(null);
let actSeq = 0;
async function loadActs() {
  if (view.value !== "time") return;
  const n = ++actSeq;
  const type = TYPE_FILTERS.filter((f) => types.value.includes(f.key)).flatMap((f) => f.types).join(",");
  const q = new URLSearchParams({ ...(type ? { type } : {}), ...(origins.value.length ? { origin: origins.value.join(",") } : {}) });
  try {
    const qs = q.toString();
    const r = await get<NonNullable<typeof acts.value>>(`/api/work/activities${qs ? `?${qs}` : ""}`);
    if (n === actSeq) acts.value = r;
  } catch (e) {
    if (n === actSeq) toast((e as Error).message, "error");
  }
}
watch([view, types, origins], () => void loadActs(), { immediate: true, deep: true });
const toggle = (list: string[], key: string) => (list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);
const day = computed(() => (typeof route.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(route.query.day) ? route.query.day : ""));
const today = computed(() => dayKey(Date.now()));
const shownLimit = ref(60);
watch([types, origins, day], () => (shownLimit.value = 60), { deep: true });
const filtered = computed(() => (acts.value?.items ?? []).filter((c) => !day.value || dayKey(c.at) === day.value));
const byDay = computed(() => {
  const out: { day: string; items: ChangeLite[] }[] = [];
  for (const c of filtered.value.slice(0, shownLimit.value)) {
    const d = dayKey(c.at);
    const last = out[out.length - 1];
    if (last?.day === d) last.items.push(c);
    else out.push({ day: d, items: [c] });
  }
  return out;
});
const dayCount = (d: string) => filtered.value.filter((c) => dayKey(c.at) === d).length;
const chart = computed(() => {
  const days = acts.value?.days ?? [];
  return {
    labels: days.map((d) => d.date.slice(5).replace("-", "/")),
    series: [{ name: "变化", values: days.map((d) => d.count) }],
    links: days.map((d) => `#/?view=time&day=${d.date}`),
    highlight: day.value ? day.value.slice(5).replace("-", "/") : undefined,
  };
});

// ---- the side sheet ----------------------------------------------------------------------------
const sheet = ref<{ change?: ChangeLite; next?: NextLite; lineTitle?: string; readonly?: boolean } | null>(null);
/** A change or next step of a line that is not theirs opens read-only. */
const notMine = (lineId: string) => data.value?.lines.find((l) => l.id === lineId)?.mine === false;
const openChange = (c: ChangeLite) => (sheet.value = { change: c, readonly: notMine(c.lineId) });
const openNext = (n: NextLite, l: Line) => (sheet.value = { next: n, lineTitle: l.title, readonly: l.mine === false });
function changed() {
  void load();
  void loadActs();
}

// ---- live ---------------------------------------------------------------------------------------
let timer: ReturnType<typeof setTimeout> | undefined;
function soon() {
  clearTimeout(timer);
  timer = setTimeout(() => { void load(); void loadActs(); }, 400);
}
const off = onServerEvent((e) => {
  if ((e.type === "changed" && e.entity === "item") || e.type === "ask") soon();
  if (e.type === "run" || e.type === "notification") void loadHome();
});
const offResync = onServerResync(() => { void load(); void loadHome(); void loadActs(); });
onBeforeUnmount(() => { ++seq; ++proposalSeq; ++actSeq; ++endedSeq; off(); offResync(); clearTimeout(timer); clearTimeout(endedTimer); });

// ---- 观察中 and 已结束 (src/context/items/changes/lifecycle.ts) ---------------------------------------------------
const active = computed(() => (data.value?.lines ?? []).filter((l) => l.phase !== "watching" && !l.tentative));
// 助手自己归的线（src/context/items/tentative.ts）：不问本人，在这里留下或解散。
const tentative = computed(() => (data.value?.lines ?? []).filter((l) => l.phase !== "watching" && l.tentative));
const tentativeBusy = ref("");
async function settleTentative(l: Line, keep: boolean) {
  if (tentativeBusy.value) return;
  if (!keep && !(await confirmDialog(`解散「${l.title}」？`, { message: "线会取消，下面的事项各自留着，一件都不会关。两周内不会再归出同名的线。", okText: "解散", danger: true }))) return;
  tentativeBusy.value = l.id;
  try {
    await post(`/api/work/${encodeURIComponent(l.id)}/tentative`, { keep });
    toast(keep ? "留下了，以后和别的线一样" : "解散了，下面的事项各自留着");
    await load();
  } catch (e) { toast((e as Error).message, "error"); }
  finally { tentativeBusy.value = ""; }
}
const watching = computed(() => (data.value?.lines ?? []).filter((l) => l.phase === "watching"));
const watchHolds = (l: Line) => [
  l.watch?.flaggedMetrics ? { text: `${l.watch.flaggedMetrics} 处指标越过门槛`, warn: true } : null,
  l.watch?.openProblems ? { text: `${l.watch.openProblems} 个问题没结`, warn: true } : null,
  l.watch?.openItems ? { text: `${l.watch.openItems} 件没结`, warn: false } : null,
].filter((x): x is { text: string; warn: boolean } => !!x);

const ENDED_KEY = "omem.workEnded";
const endedOpen = ref((() => { try { return localStorage.getItem(ENDED_KEY) === "1"; } catch { return false; } })());
function toggleEnded() {
  endedOpen.value = !endedOpen.value;
  try { localStorage.setItem(ENDED_KEY, endedOpen.value ? "1" : "0"); } catch { /* private mode */ }
}
// What the list shows: the overview's recent ones until the owner searches or pages back.
const endedQ = ref("");
const endedRows = ref<EndedLine[]>([]), endedMore = ref(false), endedBusy = ref(false), endedOwn = ref(false);
watch(data, (d) => { if (d && !endedOwn.value) { endedRows.value = d.ended; endedMore.value = d.endedMore; } });
let endedSeq = 0;
async function loadEnded(more = false) {
  const n = ++endedSeq;
  endedBusy.value = true;
  const last = endedRows.value.at(-1);
  const q = new URLSearchParams({ ...(endedQ.value.trim() ? { q: endedQ.value.trim() } : {}), ...(more && last?.closedAt ? { before: last.closedAt } : {}) });
  try {
    const r = await get<{ items: EndedLine[]; more: boolean }>(`/api/work/ended?${q.toString()}`);
    if (n !== endedSeq) return;
    endedRows.value = more ? [...endedRows.value, ...r.items] : r.items;
    endedMore.value = r.more;
    endedOwn.value = more || !!endedQ.value.trim();
  } catch (e) {
    if (n === endedSeq) toast((e as Error).message, "error");
  } finally {
    if (n === endedSeq) endedBusy.value = false;
  }
}
let endedTimer: ReturnType<typeof setTimeout> | undefined;
watch(endedQ, () => {
  clearTimeout(endedTimer);
  endedTimer = setTimeout(() => {
    if (!endedQ.value.trim() && data.value) { ++endedSeq; endedOwn.value = false; endedRows.value = data.value.ended; endedMore.value = data.value.endedMore; endedBusy.value = false; return; }
    void loadEnded();
  }, 300);
});
const endedGroups = computed(() => byMonth(endedRows.value));

// ---- the rest ------------------------------------------------------------------------------------
const dateLine = computed(() => fmt(Date.now(), { month: "long", day: "numeric", weekday: "long" }));
const todayChanges = computed(() => (data.value?.lines ?? []).reduce((n, l) => n + l.counts.today, 0));
const looseShown = computed(() => (data.value?.loose ?? []).slice(0, 30));
const looseWhen = (i: ItemLite) => [itemKindLabel[i.kind] ?? i.kind, i.waitingOn ? `等 ${i.waitingOn}` : "", i.dueAt ? `截止 ${fmtTime(i.dueAt)}` : "", i.remindAt ? `提醒 ${fmtTime(i.remindAt)}` : ""].filter(Boolean).join(" · ");
const looseIcon = (k: string) => ({ waiting: "user", reminder: "bell", decision: "alert", watch: "eye" })[k] ?? "checkbox";
function toWaiting() {
  document.getElementById("work-waiting")?.scrollIntoView({ behavior: "smooth", block: "start" });
}
async function newLine() {
  const r = await promptDialog("新建工作线", {
    message: "这几周你在推进的一件事，比如“退款改造”。建好后把相关的事项挂到它下面，每天整理一句现状和下一步。",
    fields: [{ id: "title", label: "名字", value: "", required: true, maxLength: 80 }, { id: "goal", label: "目标（一句话，可不填）", value: "", maxLength: 400 }],
    okText: "建",
  });
  if (!r?.title?.trim()) return;
  try {
    // Someone else makes theirs where they may (their own space when the current one is not).
    const space = !shared.value || capIn("items.edit", state.space) ? state.space : undefined;
    const made = await post<{ id: string }>("/api/items", { kind: "line", title: r.title.trim(), detail: r.goal?.trim() ?? "", ...(space ? { space } : {}) });
    void router.push(`/work/${made.id}`);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

// The question box on the right: a question goes to the assistant like on 问答.
const question = ref("");
const asking = ref(false);
const prompts = ["今天有什么要我处理的？", "这周各条线进展怎么样？", "哪条线有风险，卡在哪？"];
async function ask(text = question.value) {
  if (!text.trim() || asking.value) return;
  asking.value = true;
  try {
    const r = await post<{ conversationId: string }>("/api/ask", { text, space: state.space });
    void router.push(`/ask/${r.conversationId}`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    asking.value = false;
  }
}
</script>

<template>
  <div class="page work">
    <header class="page-head top">
      <div class="title">
        <h1>本月在推进</h1>
        <p v-if="shared">{{ dateLine }}<template v-if="data"> · {{ active.length }} 条工作线{{ watching.length ? ` · ${watching.length} 条观察中` : "" }}</template><template v-if="!canMake"> · 只读</template></p>
        <p v-else>{{ dateLine }}<template v-if="data"> · {{ active.length }} 条工作线{{ watching.length ? ` · ${watching.length} 条观察中` : "" }}{{ todayChanges ? ` · 今天 ${todayChanges} 条变化` : "" }}</template></p>
      </div>
      <span class="spacer" />
      <div v-if="!shared || canMake || waitingMerged?.total" class="tools row wrap">
        <button v-if="waitingMerged?.total" type="button" class="confirm-pill" @click="toWaiting"><Icon name="inbox" :size="14" />共 {{ waitingMerged.total }} 条需要你确认</button>
        <UiSegmented v-if="!shared" v-model="view" size="sm" aria-label="怎么看" :options="views" />
        <button v-if="!shared || canMake" type="button" class="btn ghost sm" @click="newLine"><Icon name="plus" :size="14" />工作线</button>
      </div>
    </header>

    <ModuleSlot place="work" />
    <p v-if="error && !data" class="err" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>

    <div class="grid" :class="{ solo: !rail }">
      <main class="main">
        <!-- Someone else's 今天 (the owner's is the morning card): one line, opened on demand. -->
        <section v-if="shared && todayText" class="today-mini" aria-label="今天">
          <button type="button" class="etoggle" :aria-expanded="todayOpen" aria-controls="today-body" @click="todayOpen = !todayOpen">
            <Icon name="right" :size="14" class="chev" :class="{ open: todayOpen }" />{{ todayText.title }}<span class="muted small">你的小结</span>
          </button>
          <div v-if="todayOpen" id="today-body" class="today-body"><Markdown :source="todayText.body" compact /></div>
        </section>
        <!-- 按工作线 -->
        <template v-if="view === 'lines'">
          <Skeleton v-if="!data && !error" variant="cards" :rows="3" />
          <template v-else-if="data">
            <p v-if="routineNote" class="small muted routine">{{ routineNote }} · <router-link to="/account">在账号页看</router-link></p>
            <div v-if="!data.lines.length && shared" class="card pad empty-lines">
              <strong>还没有你能看的工作线</strong>
              <p class="muted small">{{ canMake ? "你能读的空间里有了工作线，或你把自己的事项建成线以后，会出现在这里。" : "你能读的空间里有了工作线以后，会出现在这里。" }}</p>
              <div v-if="canMake"><button class="btn sm primary" @click="newLine"><Icon name="plus" :size="14" />新建工作线</button></div>
            </div>
            <div v-else-if="!data.lines.length" class="card pad empty-lines">
              <strong>还没有工作线</strong>
              <p class="muted small">工作线是这几周你在推进的一件事，相关的需求、缺陷、待办挂在它下面。每晚整理近况时，助手会把你正在推的几件事自己归成线（列在“助手自己归的”，不用你确认，可以留下或解散）；也可以自己建。走流程的事项、挂了别的事项的事项也会显示在这里。</p>
              <div><button class="btn sm primary" @click="newLine"><Icon name="plus" :size="14" />新建工作线</button></div>
            </div>
            <WorkLine v-for="l in active" :key="l.id" :line="l" :readonly="l.mine === false" @change="openChange" @next="openNext" />

            <!-- 助手自己归的线：不推卡片、不要批准；留下就和别的线一样，解散后事项各自留着。 -->
            <section v-if="tentative.length" class="watching tentative" aria-labelledby="tentative-title">
              <h2 id="tentative-title" class="section-title row">助手自己归的 <span class="count">{{ tentative.length }}</span><span class="spacer" /><span class="small muted hint">暂定的线：它自己跟着，有要你定的事才会找你</span></h2>
              <div class="wgrid">
                <div v-for="l in tentative" :key="l.id" class="wcard tcard">
                  <span class="whead"><router-link :to="`/work/${l.id}`" class="wtitle">{{ l.title }}</router-link></span>
                  <span v-if="l.now" class="wnow">{{ l.now.text }}</span>
                  <span v-else class="wnow muted">{{ l.children.length }} 件事项，还没整理出现状</span>
                  <span v-if="l.mine !== false" class="tacts">
                    <button type="button" class="btn sm" :disabled="tentativeBusy === l.id" @click="settleTentative(l, true)">留下</button>
                    <button type="button" class="btn ghost sm" :disabled="tentativeBusy === l.id" @click="settleTentative(l, false)">解散</button>
                  </span>
                </div>
              </div>
            </section>

            <!-- 观察中: done, watched a while; nothing new and it ends by itself. -->
            <section v-if="watching.length" class="watching" aria-labelledby="watching-title">
              <h2 id="watching-title" class="section-title row">观察中 <span class="count">{{ watching.length }}</span><span class="spacer" /><span class="small muted hint">期间照读群、照取指标，没有新问题会自己结束</span></h2>
              <div class="wgrid">
                <router-link v-for="l in watching" :key="l.id" :to="`/work/${l.id}`" class="wcard">
                  <span class="whead">
                    <span class="wtitle">{{ l.title }}</span>
                    <span v-if="l.watchUntil" class="wuntil">观察到 {{ dayLabel(l.watchUntil) }}</span>
                  </span>
                  <span v-if="l.now" class="wnow">{{ l.now.text }}</span>
                  <span v-else-if="l.partial" class="wnow muted">这条线有一部分你看不到</span>
                  <span v-if="!l.partial" class="wholds">
                    <span v-for="h in watchHolds(l)" :key="h.text" class="hold" :class="{ warn: h.warn }">{{ h.text }}</span>
                    <span v-if="!watchHolds(l).length" class="hold ok">没有新问题</span>
                  </span>
                </router-link>
              </div>
            </section>

            <!-- 已结束: by month, searchable, older ones page in. -->
            <section v-if="data.ended.length || endedQ" class="ended" aria-labelledby="ended-title">
              <h2 id="ended-title" class="section-title">
                <button type="button" class="etoggle" :aria-expanded="endedOpen" aria-controls="ended-body" @click="toggleEnded">
                  <Icon name="right" :size="14" class="chev" :class="{ open: endedOpen }" />已结束 <span class="count">{{ data.ended.length }}{{ data.endedMore ? "+" : "" }}</span>
                </button>
              </h2>
              <div v-if="endedOpen" id="ended-body" class="ebody">
                <label class="esearch"><Icon name="search" :size="14" /><input v-model="endedQ" type="search" placeholder="搜以前的线：名字、目标、小结" aria-label="搜已结束的工作线" /></label>
                <Skeleton v-if="endedBusy && !endedRows.length" variant="list" :rows="3" />
                <p v-else-if="!endedRows.length" class="muted small">{{ endedQ.trim() ? "没有找到这样的线。" : "还没有结束的线。" }}</p>
                <div v-for="g in endedGroups" :key="g.key" class="month">
                  <h3 class="mhead">{{ g.label }}<span class="muted">{{ g.items.length }} 条</span></h3>
                  <router-link v-for="e in g.items" :key="e.id" :to="`/work/${e.id}`" class="erow">
                    <Icon :name="e.status === 'cancelled' ? 'x' : 'check'" :size="14" class="eicon" :class="{ dropped: e.status === 'cancelled' }" />
                    <span class="emain">
                      <span class="etitle">{{ e.title }}</span>
                      <span class="eline">{{ endedLine(e) }}</span>
                    </span>
                    <span class="ewhen">{{ e.status === "cancelled" ? "放弃" : "结束" }} · {{ e.closedAt ? dayLabel(e.closedAt) : "" }}</span>
                  </router-link>
                </div>
                <button v-if="endedMore" type="button" class="btn sm more-btn" :disabled="endedBusy" @click="loadEnded(true)">{{ endedBusy ? "加载中…" : "查看更多" }}</button>
              </div>
            </section>

            <section v-if="data.loose.length" class="loose">
              <h2 class="section-title row">不在任何线里的事项 <span class="count">{{ data.loose.length }}</span><span class="spacer" /><router-link to="/items" class="small">全部事项</router-link></h2>
              <div class="list">
                <router-link v-for="i in looseShown" :key="i.id" :to="`/items/${i.id}`" class="li">
                  <Icon :name="looseIcon(i.kind)" :size="15" />
                  <span class="grow"><span class="lt">{{ i.title }}</span><span class="muted small">{{ looseWhen(i) }}</span></span>
                </router-link>
              </div>
              <router-link v-if="data.loose.length > looseShown.length" to="/items" class="small more">还有 {{ data.loose.length - looseShown.length }} 件，在事项页看</router-link>
            </section>
          </template>
        </template>

        <!-- 按时间 -->
        <template v-else-if="view === 'time'">
          <div class="filters">
            <div class="chips" role="group" aria-label="变化的种类">
              <button v-for="f in TYPE_FILTERS" :key="f.key" type="button" class="chip" :aria-pressed="types.includes(f.key)" @click="types = toggle(types, f.key)">{{ f.label }}</button>
            </div>
            <div class="chips" role="group" aria-label="从哪里看到的">
              <button v-for="f in ORIGIN_FILTERS" :key="f.key" type="button" class="chip" :aria-pressed="origins.includes(f.key)" @click="origins = toggle(origins, f.key)">{{ f.label }}</button>
            </div>
          </div>
          <Skeleton v-if="!acts" variant="cards" :rows="3" />
          <template v-else>
            <div class="days card pad narrow-only">
              <BarChart title="最近 30 天的变化" caption="一根一天 · 点一根只看那天" unit="条" :labels="chart.labels" :series="chart.series" :links="chart.links" :highlight="chart.highlight" :table="false" />
            </div>
            <p v-if="day" class="small dayf">只看 {{ dayKeyLabel(day, today) }} · <router-link :to="{ path: '/', query: { view: 'time' } }">看全部</router-link></p>
            <p v-if="!filtered.length" class="muted">{{ types.length || origins.length || day ? "这些条件下没有变化。" : "最近 30 天还没有记下的变化。事项跟进、流程、指标和在跟的问题有了结论会记在这里。" }}</p>
            <section v-for="g in byDay" :key="g.day" class="day">
              <h2 class="day-head"><span>{{ dayKeyLabel(g.day, today) }}</span><span class="muted">{{ dayCount(g.day) }} 条</span></h2>
              <WorkChange v-for="c in g.items" :key="c.id" :change="c" line @open="openChange" @changed="changed" />
            </section>
            <button v-if="filtered.length > shownLimit" type="button" class="btn sm more-btn" @click="shownLimit += 60">再看 {{ Math.min(60, filtered.length - shownLimit) }} 条（共 {{ filtered.length }} 条）</button>
          </template>
        </template>

        <!-- 按阶段 -->
        <FlowBoard v-else />

        <section v-if="home && (home.notifications.length || home.runs.length)" class="recent">
          <div v-if="home.notifications.length" class="block">
            <h2 class="section-title row">最近通知<span class="spacer" /><router-link to="/notifications" class="small muted">全部</router-link></h2>
            <div class="list">
              <a v-for="n in home.notifications.slice(0, 5)" :key="n.id" :href="n.link ?? '#/notifications'" class="li" :class="{ unread: n.unread }"><Icon name="bell" :size="15" /><span class="grow"><span class="lt">{{ n.title }}</span><span class="muted small">{{ relTime(n.at) }}</span></span></a>
            </div>
          </div>
          <div v-if="home.runs.length" class="block">
            <h2 class="section-title row">后台运行<span class="spacer" /><router-link to="/runs" class="small muted">全部</router-link></h2>
            <div class="list">
              <router-link v-for="r in home.runs.slice(0, 5)" :key="r.id" :to="`/runs/${r.id}`" class="li">
                <span class="status" :class="r.status" />
                <span class="grow"><span class="lt">{{ r.title }}</span><span class="muted small">{{ runKindLabel[r.kind] ?? r.kind }} · {{ runStatusText(r) }} · {{ relTime(r.createdAt) }}</span></span>
              </router-link>
            </div>
          </div>
        </section>
      </main>

      <aside v-if="rail" class="rail">
        <!-- 按时间: the days, a column each, beside the list (a column opens that day). -->
        <div v-if="view === 'time' && acts" class="days card pad wide-only">
          <BarChart title="最近 30 天的变化" caption="一根一天 · 点一根只看那天" unit="条" :labels="chart.labels" :series="chart.series" :links="chart.links" :highlight="chart.highlight" :table="false" />
        </div>
        <form v-if="!shared || hasCap('ask.send')" class="askbox card" @submit.prevent="ask()">
          <label for="work-ask" class="ask-head">问点什么</label>
          <textarea id="work-ask" v-model="question" rows="2" placeholder="问一条线的进展，或交代一件事" @keydown.enter.exact.prevent="ask()" />
          <div class="row wrap prompts">
            <button v-for="p in prompts" :key="p" type="button" class="chip" :disabled="asking" @click="ask(p)">{{ p }}</button>
          </div>
        </form>
        <Skeleton v-if="!data" variant="list" :rows="4" />
        <WorkWaiting v-else :waiting="data.waiting" :pending="data.pending" :merged="waitingMerged" @changed="load" @change="openChange" />
        <PluginSlots v-if="!shared" at="today" />
        <section v-if="moduleOn('intake') && data?.places.length" class="places">
          <h2 class="section-title">在跟的问题</h2>
          <router-link v-for="p in data.places" :key="p.id" :to="`/listen/${p.id}`" class="place">
            <Icon name="eye" :size="15" />
            <span class="grow">{{ p.name }}</span>
            <span class="n" :class="{ zero: !p.openProblems }">{{ p.openProblems ? `${p.openProblems} 个` : "没有" }}</span>
          </router-link>
        </section>
        <SituationList v-if="!shared && data" />
        <router-link v-if="moduleOn('learn') && home?.study.due" to="/learn" class="card pad study"><Icon name="cap" :size="16" /><span><strong>{{ home.study.due }} 张卡片待复习</strong><span class="muted small"> · 今天已复习 {{ home.study.reviewedToday }} 张</span></span></router-link>
      </aside>
    </div>

    <WorkSheet v-if="sheet" :change="sheet.change" :next="sheet.next" :line-title="sheet.lineTitle" :readonly="!!sheet.readonly" @close="sheet = null" @changed="changed" />
  </div>
</template>

<style scoped>
.work { max-width: 1320px; }
/* The page head is the shared `.page-head`; its right end lines up with the rail's cards. */
.top { gap: 12px 16px; padding-right: 8px; }
.title p { font-size: 13px; }
.tools { gap: 10px; align-items: center; }
.confirm-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 12px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--warn) 40%, var(--line));
  background: var(--warn-soft); color: var(--warn); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
  box-shadow: var(--shadow);
}
.confirm-pill:hover { background-image: linear-gradient(var(--hover), var(--hover)); }
.err { color: var(--danger); }
/* The rail's rows (WorkWaiting) reach 8px past their text for the hover background; the rail keeps
   8px of padding on the right so they stay inside it. */
.grid { display: grid; grid-template-columns: minmax(0, 1fr) 328px; gap: 28px; align-items: start; }
/* Someone else's read of the owner's lines: no rail, the lines at reading width. */
.grid.solo { grid-template-columns: minmax(0, 1fr); max-width: 960px; }
.main { display: grid; gap: 14px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.rail { display: grid; gap: 24px; min-width: 0; grid-template-columns: minmax(0, 1fr); padding-right: 8px; }
.empty-lines { display: grid; gap: 8px; }
.routine { margin: 0; }
/* Someone else's 今天: one quiet line above the page, opened on demand. */
.today-mini { padding: 8px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); min-width: 0; }
.today-mini .etoggle { font-size: 14px; font-weight: 600; gap: 8px; }
.today-mini .etoggle .muted { font-weight: 400; }
.today-body { margin-top: 8px; min-width: 0; overflow-wrap: anywhere; }

/* 观察中: smaller cards, two to a row where there is room. */
.watching { margin-top: 10px; min-width: 0; }
.watching .section-title { flex-wrap: wrap; gap: 4px 8px; }
.watching .hint { font-weight: 400; }
.wgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(300px, 100%), 1fr)); gap: 10px; }
.wcard {
  display: grid; gap: 6px; align-content: start; min-width: 0; padding: 12px 14px;
  border: 1px solid var(--line); border-left: 3px solid color-mix(in srgb, var(--accent) 55%, var(--line));
  border-radius: var(--radius); background: var(--panel); color: inherit;
}
.wcard:hover { text-decoration: none; border-color: var(--line-strong); border-left-color: var(--accent); }
.wcard:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.whead { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; }
.wtitle { font-family: var(--serif); font-size: 15.5px; font-weight: 650; color: var(--ink); overflow-wrap: anywhere; min-width: 0; }
.wuntil { font-size: 12px; color: var(--accent); white-space: nowrap; }
.wnow { font-size: 13px; line-height: 1.6; color: var(--ink-2); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.wholds { display: flex; flex-wrap: wrap; gap: 4px 6px; }
.hold { font-size: 12px; padding: 1px 8px; border-radius: 999px; background: var(--sunken); color: var(--ink-2); }
.hold.warn { background: var(--warn-soft); color: var(--warn); }
.hold.ok { background: none; padding: 1px 0; color: var(--muted); }

.tcard { border-left-style: dashed; }
.tcard .wtitle:hover { text-decoration: underline; }
.tacts { display: flex; flex-wrap: wrap; gap: 6px; }

/* 已结束: a disclosure, then months of one-line rows. */
.ended { margin-top: 10px; min-width: 0; border-top: 1px solid var(--line); padding-top: 12px; }
.ended .section-title { margin: 0; }
.etoggle { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font: inherit; color: inherit; border-radius: 6px; }
.etoggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chev { color: var(--muted); transition: transform 0.15s ease; }
.chev.open { transform: rotate(90deg); }
.ebody { display: grid; gap: 10px; margin-top: 10px; min-width: 0; }
.esearch { display: flex; align-items: center; gap: 6px; max-width: 420px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); color: var(--muted); }
.esearch:focus-within { border-color: var(--accent); }
.esearch input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; font: inherit; font-size: 13.5px; color: var(--ink); }
.month { display: grid; min-width: 0; }
.mhead { display: flex; gap: 8px; align-items: baseline; font-size: 12.5px; font-weight: 600; letter-spacing: 0.04em; color: var(--muted); margin: 4px 0 2px; }
.mhead .muted { font-weight: 400; letter-spacing: 0; }
.erow { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; border-radius: 8px; color: inherit; min-width: 0; }
.erow:hover { background: var(--hover); box-shadow: -8px 0 0 var(--hover), 8px 0 0 var(--hover); text-decoration: none; }
.eicon { margin-top: 3px; color: var(--ok); flex: none; }
.eicon.dropped { color: var(--muted); }
.emain { flex: 1; min-width: 0; display: grid; gap: 1px; }
.etitle { font-size: 14px; color: var(--ink); overflow-wrap: anywhere; }
.eline { font-size: 12.5px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ewhen { flex: none; font-size: 12px; color: var(--muted); white-space: nowrap; margin-top: 2px; }
@media (max-width: 560px) {
  .erow { flex-wrap: wrap; }
  .ewhen { margin-left: 24px; order: 3; }
}
.count { margin-left: 4px; color: var(--muted); font-weight: 400; }
.loose { margin-top: 14px; }
/* Rows line up with the section title; the hover background reaches past the text with a shadow,
   which (unlike a negative margin) does not widen the column. */
.li { padding: 8px 0 !important; }
.li:hover, .place:hover { box-shadow: -10px 0 0 var(--hover), 10px 0 0 var(--hover); }
.li :deep(svg) { margin-top: 3px; flex: none; color: var(--muted); }
.grow { flex: 1; min-width: 0; display: grid; gap: 1px; }
.lt { overflow-wrap: anywhere; font-size: 14px; }
.more { display: inline-block; margin-top: 6px; }
.recent { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 24px; margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--line); }
.recent .lt { font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.unread .lt { font-weight: 600; }
.status { width: 8px; height: 8px; border-radius: 50%; margin-top: 7px; background: var(--line-strong); flex: none; }
.status.running, .status.queued { background: var(--accent); }
.status.done { background: var(--ok); }
.status.failed { background: var(--danger); }

.filters { display: flex; flex-wrap: wrap; gap: 8px 18px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { border: 1px solid var(--line); background: var(--panel); border-radius: 999px; padding: 3px 11px; font: inherit; font-size: 12.5px; color: var(--ink-2); cursor: pointer; }
.chip:hover { border-color: var(--line-strong); }
.chip[aria-pressed="true"] { background: var(--ink); border-color: var(--ink); color: var(--panel); }
.chip:disabled { opacity: 0.6; cursor: default; }
.days { display: grid; gap: 6px; --chart-surface: var(--panel); }
.dayf { margin: 0; color: var(--ink-2); }
.day { display: grid; gap: 8px; min-width: 0; }
.day-head { display: flex; gap: 10px; align-items: baseline; font-family: var(--serif); font-size: 16px; font-weight: 650; margin: 10px 0 0; }
.day-head .muted { font-family: var(--sans); font-size: 12px; font-weight: 400; }
.more-btn { justify-self: start; }

.askbox { padding: 12px 14px; display: grid; gap: 8px; box-shadow: var(--shadow); }
.ask-head { font-family: var(--serif); font-size: 15px; font-weight: 650; }
.askbox textarea { border: 0; outline: 0; resize: none; background: none; font: inherit; font-size: 14.5px; line-height: 1.6; color: var(--ink); padding: 0; }
.prompts { gap: 6px; }
.places { display: grid; gap: 2px; }
.place { display: flex; gap: 8px; align-items: center; padding: 7px 0; border-radius: 8px; color: inherit; font-size: 13px; }
.place:hover { background: var(--hover); text-decoration: none; }
.place :deep(svg) { color: var(--muted); flex: none; }
.place .n { font-size: 12px; color: var(--warn); font-weight: 600; }
.place .n.zero { color: var(--muted); font-weight: 400; }
.study { display: flex; gap: 10px; align-items: center; color: inherit; }
.study:hover { text-decoration: none; border-color: var(--line-strong); }
.narrow-only { display: none; }
@media (max-width: 1000px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
  .narrow-only { display: grid; }
  .wide-only { display: none; }
}
</style>

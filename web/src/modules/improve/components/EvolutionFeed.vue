<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, post } from "../../../api";
import { compactDiff, diffLines } from "../../../lib/diff";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { placeText, type ShareContent } from "../../skills/lib/personal-skills";
import { fmtTime, relTime, state, toast } from "../../../store";
import AdoptShareDialog from "../../share/components/AdoptShareDialog.vue";
import EvalCollectButton from "./EvalCollectButton.vue";
import EvolutionCompare from "./EvolutionCompare.vue";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/**
 * 进化: what changed how omem works, from every source, as one list (src/loops/improve/evolution.ts) —
 * who made or proposed it, what it changed, what will differ, and its state, with 撤回 / 采纳 / 不要
 * and 接着改 on the row. A row opens to why (the runs behind it), the replays that tried it, and the
 * link to the full comparison, which opens in a sheet over the list (EvolutionCompare, `?change=<id>`
 * in the address: the browser's back closes it). `profile` / `skill` narrow the same list to that one;
 * `short` is how it sits inside that profile's or skill's own page: a few rows, no filters, a link to
 * the full page (`#/evolution`), where the filters live in the address.
 *
 * 接着改 takes the entry into a conversation with the assistant (views/Ask.vue `?draft=&evolution=`);
 * what is changed there comes back as a new entry that names this one (`follows` / `followedBy`).
 */
type State = "applied" | "pending" | "undone" | "auto-undone" | "expired" | "rejected" | "superseded";
type Action = "undo" | "adopt" | "reject";
type Ref = { id: string; at: string; by: string; what: string; state: State };
type Entry = {
  id: string; at: string; by: { key: string; name: string }; object: { type: string; label: string; name: string; link: string | null };
  effect: string; reason: string | null; state: State; actions: Action[]; daysLeft: number | null; compare: string | null; runs: string[]; tally: { wins: number; losses: number } | null;
  revise: boolean; follows: Ref | null; followedBy: Ref[];
};
type Detail = {
  compare: unknown[] | null;
  proposal: { kind: "prompt" | "skill" | "settings" | "share"; target: string; content: Record<string, unknown>; current: string | null } | null;
  runs: { id: string; title: string; kind: string }[];
  replays: { id: string; at: string; axis: string; verdict: string | null; question: string; baseRunId: string; baselineRunId: string | null; armRunId: string | null; reason: string | null }[];
};

const props = defineProps<{ profile?: string; skill?: string; short?: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const narrowed = computed(() => !!props.short);
/** Rows shown inside a profile's or a skill's page; the rest is on the full page. */
const SHORT = 6;

const route = useRoute();
const router = useRouter();
/** On the full page the filters are part of the address: coming back to it (from a conversation, a run) finds them as they were. */
const q = (k: string) => (!narrowed.value && typeof route.query[k] === "string" ? (route.query[k] as string) : "");
const days = ref<30 | 90 | 0>(q("days") === "90" ? 90 : q("days") === "all" ? 0 : 30);
const loading = ref(true);
const error = ref("");
const entries = ref<Entry[]>([]);
const summary = ref({ applied: 0, undone: 0, pending: 0 });
let seq = 0;
/** The read in flight, for what has to wait for the list (landing on an entry). */
let latest: Promise<void> = Promise.resolve();
const load = () => (latest = read());
async function read() {
  const mine = ++seq;
  loading.value = true;
  error.value = "";
  try {
    const q = new URLSearchParams({ days: String(narrowed.value ? 90 : days.value) });
    if (props.profile) q.set("profile", props.profile);
    if (props.skill) q.set("skill", props.skill);
    const r = await get<{ entries: Entry[]; summary: typeof summary.value }>(`/api/evolution?${q}`);
    if (mine !== seq) return;
    entries.value = r.entries;
    summary.value = r.summary;
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
onMounted(load);
watch(() => [props.profile, props.skill, days.value], load);

const byFilter = ref(q("by"));
const typeFilter = ref(q("type"));
const STATES = ["applied", "pending", "undone", "closed"] as const;
const stateFilter = ref<"" | (typeof STATES)[number]>(STATES.find((x) => x === q("state")) ?? "");
/** And the other way: an address opened while the page is up (a link, the browser's back) sets them. */
watch(() => [route.query.state, route.query.by, route.query.type, route.query.days], () => {
  if (narrowed.value || route.path !== "/evolution") return;
  stateFilter.value = STATES.find((x) => x === q("state")) ?? "";
  byFilter.value = q("by");
  typeFilter.value = q("type");
  days.value = q("days") === "90" ? 90 : q("days") === "all" ? 0 : 30;
});
watch([stateFilter, byFilter, typeFilter, days], () => {
  if (narrowed.value || route.path !== "/evolution") return;
  const { state: _s, by: _b, type: _t, days: _d, ...rest } = route.query;
  void router.replace({ query: { ...rest, ...(stateFilter.value ? { state: stateFilter.value } : {}), ...(byFilter.value ? { by: byFilter.value } : {}), ...(typeFilter.value ? { type: typeFilter.value } : {}), ...(days.value !== 30 ? { days: days.value ? "90" : "all" } : {}) } });
});
const distinct = (pick: (e: Entry) => [string, string]) => [...new Map(entries.value.map(pick)).entries()].map(([value, label]) => ({ value, label }));
const byOptions = computed(() => [{ value: "", label: "所有来源" }, ...distinct((e) => [e.by.key, e.by.name])]);
const typeOptions = computed(() => [{ value: "", label: "所有对象" }, ...distinct((e) => [e.object.type, e.object.label])]);
const stateOptions = [{ value: "", label: "全部" }, { value: "applied", label: "已生效" }, { value: "pending", label: "等你定" }, { value: "undone", label: "已撤回" }, { value: "closed", label: "没采用" }] as const;
const inState = (e: Entry) => !stateFilter.value || (stateFilter.value === "undone" ? e.state === "undone" || e.state === "auto-undone" : stateFilter.value === "closed" ? e.state === "expired" || e.state === "rejected" || e.state === "superseded" : e.state === stateFilter.value);
const shown = computed(() => {
  const list = entries.value.filter((e) => (!byFilter.value || e.by.key === byFilter.value) && (!typeFilter.value || e.object.type === typeFilter.value) && inState(e));
  return narrowed.value ? list.slice(0, SHORT) : list;
});
const more = computed(() => (narrowed.value ? Math.max(entries.value.length - SHORT, 0) : 0));
const fullLink = computed(() => ({ path: "/evolution", query: { ...(props.profile ? { profile: props.profile } : {}), ...(props.skill ? { skill: props.skill } : {}) } }));

const STATE: Record<State, { text: string; tone: string }> = {
  applied: { text: "已生效", tone: "ok" }, pending: { text: "等你定", tone: "accent" }, undone: { text: "已撤回", tone: "" },
  "auto-undone": { text: "自动撤回", tone: "warn" }, expired: { text: "已过期", tone: "" }, rejected: { text: "没采用", tone: "" }, superseded: { text: "已有新版本", tone: "" },
};
const ACTION: Record<Action, string> = { undo: "撤回", adopt: "采纳", reject: "不要" };
/**
 * Someone's skill offered to the team (proposals of kind `share`, docs/v2/context/personal-skills.md 第 5 节) and a
 * member's change to a team skill: declining them may carry a word for that person, and an offered skill
 * may be taken in changed (改一下再采纳). The list knows the first by its label, the second by its detail.
 */
const isShare = (e: Pick<Entry, "id" | "object">) => e.id.startsWith("proposal:") && e.object.label === "提给团队的技能";
const fromMember = (e: Pick<Entry, "id" | "object" | "effect">) => e.id.startsWith("proposal:") && e.object.type === "skill" && (isShare(e) || / 提的改动：/.test(e.effect) || !!(detailOf(e as Entry)?.proposal?.content.from));
const actionLabel = (e: Entry, a: Action) => (a === "reject" && fromMember(e) ? "不采纳" : ACTION[a]);
const shareOf = (d: Detail | null) => (d?.proposal?.kind === "share" ? (d.proposal.content as unknown as ShareContent) : null);
const VERDICT: Record<string, string> = { win: "加上以后更好", loss: "加上以后更差", tie: "差不多", void: "作废", failed: "没跑完" };
function note(e: Entry) {
  if (e.state === "applied" && e.daysLeft !== null) return e.daysLeft > 0 ? `还能撤回 ${e.daysLeft} 天` : "今天内还能撤回";
  if (e.state === "pending" && e.daysLeft !== null) return e.daysLeft > 0 ? `${e.daysLeft} 天后过期` : "今天过期";
  return "";
}

const open = ref(new Set<string>());
const details = ref(new Map<string, Detail | "loading" | string>());
async function toggle(e: Entry) {
  const next = new Set(open.value);
  if (next.has(e.id)) next.delete(e.id);
  else {
    next.add(e.id);
    if (!details.value.has(e.id)) {
      details.value = new Map(details.value).set(e.id, "loading");
      try {
        const d = await get<Detail>(`/api/evolution/${encodeURIComponent(e.id)}`);
        details.value = new Map(details.value).set(e.id, d);
      } catch (err) {
        details.value = new Map(details.value).set(e.id, (err as Error).message);
      }
    }
  }
  open.value = next;
}
const detailOf = (e: Entry) => { const d = details.value.get(e.id); return d && typeof d === "object" ? d : null; };
const detailError = (e: Entry) => { const d = details.value.get(e.id); return typeof d === "string" && d !== "loading" ? d : ""; };
const promptDiff = (p: NonNullable<Detail["proposal"]>) => compactDiff(diffLines(p.current ?? "", String(p.content.prompt ?? "")));
function settingsLines(c: Record<string, unknown>) {
  const list = (k: string) => (Array.isArray(c[k]) ? (c[k] as string[]) : []);
  return [list("add_tools").length ? `加工具：${list("add_tools").join("、")}` : "", list("remove_tools").length ? `去掉工具：${list("remove_tools").join("、")}` : "",
    list("add_skills").length ? `挂技能：${list("add_skills").join("、")}` : "", list("remove_skills").length ? `卸技能：${list("remove_skills").join("、")}` : ""].filter(Boolean);
}

const acting = ref("");
async function act(e: Pick<Entry, "id" | "object" | "effect" | "by">, action: Action) {
  if (action === "undo" && !(await confirmDialog(`撤回这次改动？`, { message: `${e.object.label}「${e.object.name}」会恢复到改动之前。`, okText: "撤回", danger: true }))) return;
  if (action === "reject" && fromMember(e)) return rejectWithWord(e);
  acting.value = e.id;
  try {
    await post(`/api/evolution/${encodeURIComponent(e.id)}/${action}`);
    toast(action === "undo" ? "已撤回" : action === "adopt" ? "已采纳" : "已记下，不再提同样的", "ok");
    await changed(e.id);
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    acting.value = "";
  }
}
/** 不采纳 with an optional word, passed on to whoever proposed it (POST /api/profile-proposals/:id/reject). */
async function rejectWithWord(e: Pick<Entry, "id" | "object" | "by">) {
  const reason = await promptDialog(`不采纳「${e.object.name}」？`, { message: `可以写一句原因，会转告${e.by.name}；不写也行。`, placeholder: "比如：团队里已经有 weekly-report，请直接提改那个", okText: "不采纳" });
  if (reason === null) return;
  acting.value = e.id;
  try {
    await post(`/api/profile-proposals/${encodeURIComponent(e.id.slice("proposal:".length))}/reject`, reason.trim() ? { reason: reason.trim() } : {});
    toast(`已不采纳，告诉了${e.by.name}`, "ok");
    await changed(e.id);
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    acting.value = "";
  }
}
/** 改一下再采纳: the dialog needs the proposal's content, from its detail. */
const adjusting = ref<{ id: string; content: ShareContent; who: string } | null>(null);
async function adjust(e: Pick<Entry, "id" | "by">) {
  let d = details.value.get(e.id);
  if (!d || typeof d !== "object") {
    try { d = await get<Detail>(`/api/evolution/${encodeURIComponent(e.id)}`); }
    catch (err) { return toast((err as Error).message, "error"); }
    details.value = new Map(details.value).set(e.id, d);
  }
  const content = shareOf(d as Detail);
  if (content) adjusting.value = { id: e.id, content, who: e.by.name };
}
async function adjusted() {
  const id = adjusting.value!.id;
  adjusting.value = null;
  await changed(id);
}
/** Something about an entry changed (here or in the sheet): the list and what was opened of it are read again. */
async function changed(id: string) {
  details.value = new Map([...details.value].filter(([k]) => k !== id));
  await load();
  void sheet.value?.reload();
  emit("changed");
}

// ---- the full comparison, in a sheet over the list ----------------------------------------------
const sheet = ref<InstanceType<typeof EvolutionCompare>>();
/** The full page opens whatever the address names (a notification's link); a short list only what is its own. */
const compareId = computed(() => {
  const id = typeof route.query.change === "string" ? route.query.change : "";
  return id && (!narrowed.value || entries.value.some((e) => e.id === id)) ? id : "";
});
const openCompare = (e: Entry) => void router.push({ query: { ...route.query, change: e.id } });
function closeCompare() {
  // Opened from a page of this site (this list, a notification): back to it as it was. Opened by its address alone: the list stays.
  if (window.history.state?.back) return router.back();
  const { change: _change, ...rest } = route.query;
  void router.replace({ query: rest });
}
const entryOf = (id: string) => entries.value.find((e) => e.id === id);

// ---- 接着改: into a conversation with the assistant --------------------------------------------
/** The conversation starts from a line saying which entry; the entry itself rides with the message (POST /api/ask `evolution`), the owner writes the rest. */
function revise(e: Pick<Entry, "id" | "at" | "by" | "object" | "state">) {
  const head = `接着改${e.object.label}「${e.object.name}」（${relTime(e.at)}${e.by.name}${e.state === "pending" ? "提的，还没生效" : "改的那次"}）：`;
  void router.push({ path: "/ask", query: { draft: `${head}\n\n`, evolution: e.id } });
}
async function reviseById(id: string) {
  const e = entryOf(id) ?? (await get<{ entry: Entry }>(`/api/evolution/${encodeURIComponent(id)}`).catch(() => null))?.entry;
  if (e) revise(e);
}
async function adjustById(id: string) {
  const e = entryOf(id) ?? (await get<{ entry: Entry }>(`/api/evolution/${encodeURIComponent(id)}`).catch(() => null))?.entry;
  if (e) await adjust(e);
}
async function actById(id: string, action: Action) {
  const e = entryOf(id) ?? (await get<{ entry: Entry }>(`/api/evolution/${encodeURIComponent(id)}`).catch(() => null))?.entry;
  if (e) await act(e, action);
}

// ---- from one entry to the one it continues, or that continues it ---------------------------
const list = ref<{ scrollToIndex: (i: number, align?: "start" | "center") => Promise<void> }>();
const refWords = (r: Ref) => `${relTime(r.at)}${r.by}${r.state === "pending" || r.state === "superseded" ? "提的" : "改的"}那条`;
/** Open that entry in this list and bring it into view; a short list that does not hold it hands over to the full page. */
async function show(id: string) {
  if (narrowed.value && !shown.value.some((e) => e.id === id)) return void router.push({ path: "/evolution", query: { entry: id } });
  if (!entries.value.some((e) => e.id === id)) {
    // Older than the days listed: everything kept, once.
    if (days.value === 0) return;
    days.value = 0;
    await nextTick();
    await latest;
  }
  if (!shown.value.some((e) => e.id === id)) {
    stateFilter.value = byFilter.value = typeFilter.value = "";
    await nextTick();
  }
  const i = shown.value.findIndex((e) => e.id === id);
  if (i < 0) return;
  if (!open.value.has(id)) await toggle(shown.value[i]);
  await nextTick();
  await list.value?.scrollToIndex(i, "center");
}
/** `?entry=<id>`: land on that entry (a link from a profile's or skill's short list, or from the conversation that started from it). */
const wanted = computed(() => (!narrowed.value && typeof route.query.entry === "string" ? route.query.entry : ""));
let landing = false;
watch([wanted, loading], async ([id, busy]) => {
  if (!id || busy || landing) return;
  landing = true;
  try { await show(id); } finally { landing = false; }
  const { entry: _entry, ...rest } = route.query;
  void router.replace({ query: rest });
}, { immediate: true });
</script>

<template>
  <div class="evo" :class="{ narrowed }">
    <template v-if="!narrowed">
      <p class="sum">
        <template v-if="loading && !entries.length">正在读取…</template>
        <template v-else>{{ days ? `最近 ${days} 天` : "全部记录里" }}：生效 <b>{{ summary.applied }}</b> 条，撤回 <b>{{ summary.undone }}</b> 条，等你定 <b>{{ summary.pending }}</b> 条。</template>
      </p>
      <div class="filters">
        <UiSegmented v-model="stateFilter" size="sm" aria-label="状态" :options="[...stateOptions]" />
        <UiSelect v-model="byFilter" size="sm" width="150px" :options="byOptions" aria-label="来源" />
        <UiSelect v-model="typeFilter" size="sm" width="150px" :options="typeOptions" aria-label="对象" />
        <span class="spacer" />
        <UiSegmented v-model="days" size="sm" aria-label="时间范围" :options="[{ value: 30, label: '30 天' }, { value: 90, label: '90 天' }, { value: 0, label: '全部' }]" />
      </div>
    </template>
    <Skeleton v-if="loading && !entries.length" variant="lines" :rows="narrowed ? 3 : 8" />
    <p v-else-if="error" class="muted small">{{ error }}</p>
    <p v-else-if="!shown.length" class="muted small">{{ entries.length ? "这个筛选下没有记录。" : narrowed ? "最近没有改动。" : "这段时间没有改动。助手改了技能、角色、规则，或者复盘提了改进，都会出现在这里。" }}</p>
    <VirtualList v-else ref="list" :items="shown" :item-key="(e) => e.id" :estimate="76">
      <template #default="{ item: e }">
        <article class="entry" :class="{ open: open.has(e.id) }">
          <div class="line">
            <button class="fold" :aria-expanded="open.has(e.id)" :aria-label="open.has(e.id) ? '收起' : '展开依据和验证'" @click="toggle(e)"><Icon :name="open.has(e.id) ? 'down' : 'right'" :size="13" /></button>
            <div class="main" @click="toggle(e)">
              <div class="meta small">
                <span class="muted nowrap" :title="fmtTime(e.at)">{{ relTime(e.at) }}</span>
                <span class="who">{{ e.by.name }}</span>
                <span class="what">{{ e.object.label }}「{{ e.object.name }}」</span>
                <span class="badge" :class="STATE[e.state].tone">{{ STATE[e.state].text }}</span>
                <span v-if="note(e)" class="muted nowrap">{{ note(e) }}</span>
                <span v-if="e.tally" class="muted nowrap">回放 {{ e.tally.wins }} 次变好 · {{ e.tally.losses }} 次变差</span>
                <span v-if="e.follows" class="muted nowrap">接着改的</span>
                <span v-if="e.followedBy.length" class="muted nowrap">之后接着改过 {{ e.followedBy.length }} 次</span>
              </div>
              <p class="effect" :class="{ clamp: !open.has(e.id) }">{{ open.has(e.id) ? e.effect : e.effect.replace(/\s*\n+\s*/g, " ") }}</p>
            </div>
            <div v-if="e.actions.length || e.revise" class="acts">
              <template v-for="a in e.actions" :key="a">
                <button class="btn sm" :class="a === 'adopt' ? 'primary' : 'ghost'" :disabled="acting === e.id" @click="act(e, a)">{{ actionLabel(e, a) }}</button>
                <button v-if="a === 'adopt' && isShare(e)" class="btn sm ghost" :disabled="acting === e.id" title="改名字、说明、正文或落点后再采纳" @click="adjust(e)">改一下再采纳</button>
              </template>
              <button v-if="e.revise" class="btn sm ghost" :disabled="acting === e.id" title="和助手说这条要怎么改" @click="revise(e)">接着改</button>
            </div>
          </div>
          <div v-if="open.has(e.id)" class="more small">
            <p v-if="e.reason" class="why"><span class="muted">为什么：</span>{{ e.reason }}</p>
            <p v-if="e.follows" class="refs"><span class="muted">接着这条改的：</span><button type="button" class="link" @click="show(e.follows.id)">{{ e.follows.what }} · {{ refWords(e.follows) }}</button></p>
            <p v-if="e.followedBy.length" class="refs"><span class="muted">后续：</span><button v-for="f in e.followedBy" :key="f.id" type="button" class="link" @click="show(f.id)">{{ refWords(f) }}（{{ STATE[f.state].text }}）</button></p>
            <Skeleton v-if="details.get(e.id) === 'loading'" variant="lines" :rows="2" />
            <p v-else-if="detailError(e)" class="muted">{{ detailError(e) }}</p>
            <template v-else-if="detailOf(e)">
              <p v-if="detailOf(e)!.runs.length" class="refs"><span class="muted">来自：</span><router-link v-for="r in detailOf(e)!.runs" :key="r.id" :to="`/runs/${r.id}`">{{ r.title || r.id }}</router-link></p>
              <div v-if="shareOf(detailOf(e))" class="share">
                <p class="refs">
                  <span><span class="muted">谁提的：</span>{{ e.by.name }}</span>
                  <span><span class="muted">落点：</span>{{ placeText(shareOf(detailOf(e))!.to, state.spaces) }}</span>
                  <span v-if="shareOf(detailOf(e))!.source !== shareOf(detailOf(e))!.name"><span class="muted">他那份叫：</span><code>{{ shareOf(detailOf(e))!.source }}</code></span>
                </p>
                <div class="team-copy">
                  <p class="tc-head"><span class="muted">团队版</span> <code>{{ shareOf(detailOf(e))!.name }}</code> · {{ shareOf(detailOf(e))!.description }}</p>
                  <Markdown :source="shareOf(detailOf(e))!.body" compact />
                  <details v-for="(text, path) in shareOf(detailOf(e))!.references" :key="path" class="body ref">
                    <summary><code>{{ path }}</code></summary>
                    <Markdown :source="text" compact />
                  </details>
                </div>
              </div>
              <template v-else-if="detailOf(e)!.proposal">
                <details v-if="detailOf(e)!.proposal!.kind === 'skill'" class="body">
                  <summary>提议的技能全文：{{ String(detailOf(e)!.proposal!.content.description ?? "") }}</summary>
                  <Markdown :source="String(detailOf(e)!.proposal!.content.body ?? '')" />
                </details>
                <div v-else-if="detailOf(e)!.proposal!.kind === 'prompt'" class="diff" aria-label="提示词的改动">
                  <div v-for="(l, i) in promptDiff(detailOf(e)!.proposal!)" :key="i" :class="l.op === '+' ? 'a' : l.op === '-' ? 'r' : l.op === '…' ? 'gap' : ''">{{ l.op === "…" ? "…" : `${l.op === "=" ? " " : l.op} ${l.text}` }}</div>
                </div>
                <ul v-else class="plain"><li v-for="l in settingsLines(detailOf(e)!.proposal!.content)" :key="l">{{ l }}</li></ul>
              </template>
              <div v-if="detailOf(e)!.replays.length" class="replays">
                <p class="muted">回放验证：拿过去的问题重答两遍，一遍照旧、一遍加上它，再盲评哪个好。</p>
                <div v-for="r in detailOf(e)!.replays" :key="r.id" class="replay">
                  <span class="badge" :class="r.verdict === 'win' ? 'ok' : r.verdict === 'loss' ? 'danger' : ''">{{ VERDICT[r.verdict ?? ""] ?? "还没结论" }}</span>
                  <span class="q">{{ r.question || "（没有记下问题）" }}</span>
                  <span class="links">
                    <router-link :to="`/runs/${r.baseRunId}`">当时那次</router-link>
                    <router-link v-if="r.baselineRunId" :to="`/runs/${r.baselineRunId}`">照旧重答</router-link>
                    <router-link v-if="r.armRunId" :to="`/runs/${r.armRunId}`">加上它重答</router-link>
                    <EvalCollectButton :run-id="r.baseRunId" />
                  </span>
                  <span v-if="r.reason" class="muted reason">{{ r.reason }}</span>
                </div>
              </div>
              <p v-else-if="e.object.type === 'skill' && !isShare(e)" class="muted">还没有回放验证过这条。</p>
            </template>
            <p class="refs">
              <button v-if="e.compare || detailOf(e)?.compare?.length" type="button" class="link" @click="openCompare(e)">看完整对照</button>
              <router-link v-if="e.object.link" :to="e.object.link.slice(1)">看现在的{{ e.object.label }}</router-link>
            </p>
          </div>
        </article>
      </template>
    </VirtualList>
    <p v-if="more" class="small"><router-link :to="fullLink">还有 {{ more }} 条，去「进化」页看全部</router-link></p>
    <p v-else-if="narrowed && entries.length" class="small"><router-link :to="fullLink">在「进化」页看</router-link></p>
    <EvolutionCompare v-if="compareId" ref="sheet" :id="compareId" :busy="acting === compareId" @close="closeCompare" @changed="changed(compareId)" @revise="reviseById" @act="actById" @adjust="adjustById" />
    <AdoptShareDialog v-if="adjusting" :proposal="adjusting.id.slice('proposal:'.length)" :content="adjusting.content" :who="adjusting.who" @close="adjusting = null" @done="adjusted" />
  </div>
</template>

<style scoped>
.evo { display: grid; gap: 10px; min-width: 0; }
.sum { margin: 0; color: var(--ink-2); }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.entry { border-bottom: 1px solid var(--line); padding: 10px 0; min-width: 0; }
.line { display: flex; gap: 8px; align-items: flex-start; min-width: 0; }
.fold { border: 0; background: none; color: var(--muted); padding: 3px 2px; cursor: pointer; flex: none; }
.main { flex: 1; min-width: 0; cursor: pointer; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; }
.who { color: var(--ink-2); }
.what { font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
.effect { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.effect.clamp { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.acts { display: flex; gap: 6px; flex: none; }
.more { margin: 8px 0 0 23px; display: grid; gap: 6px; min-width: 0; }
.more p { margin: 0; overflow-wrap: anywhere; }
.refs { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.link { border: 0; background: none; padding: 0; font: inherit; color: var(--accent); cursor: pointer; text-align: left; overflow-wrap: anywhere; min-width: 0; }
.link:hover, .link:focus-visible { text-decoration: underline; }
.body { min-width: 0; overflow-wrap: anywhere; }
.body summary { cursor: pointer; color: var(--ink-2); }
.plain { margin: 0; padding-left: 18px; }
.share { display: grid; gap: 8px; min-width: 0; }
.team-copy { display: grid; gap: 6px; min-width: 0; border-left: 2px solid var(--accent); padding: 4px 0 4px 12px; }
.team-copy .tc-head { overflow-wrap: anywhere; }
.team-copy .ref summary { color: var(--ink-2); }
.diff { font-family: var(--mono); font-size: 12px; white-space: pre-wrap; word-break: break-word; max-height: 320px; overflow: auto; border-radius: 6px; background: var(--sunken); padding: 6px 0; }
.diff > div { padding: 0 10px; }
.diff .a { background: var(--ok-soft); }
.diff .r { background: var(--danger-soft); }
.diff .gap { color: var(--muted); }
.replays { display: grid; gap: 6px; }
.replay { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; min-width: 0; }
.replay .q { flex: 1 1 200px; min-width: 0; overflow-wrap: anywhere; }
.replay .links { display: flex; flex-wrap: wrap; gap: 4px 10px; }
.replay .reason { flex-basis: 100%; overflow-wrap: anywhere; }
.nowrap { white-space: nowrap; }
@media (max-width: 600px) {
  /* The buttons go under the entry: beside it they leave its words a strip a few characters wide. */
  .line { flex-wrap: wrap; }
  .main { flex-basis: calc(100% - 40px); }
  .acts { margin-left: 23px; flex-wrap: wrap; }
  .filters .spacer { display: none; }
}
</style>

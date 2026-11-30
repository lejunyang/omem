<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post } from "../api";
import { compactDiff, diffLines } from "../lib/diff";
import { confirmDialog } from "../lib/dialog";
import { fmtTime, relTime, toast } from "../store";
import Icon from "./Icon.vue";
import Markdown from "./Markdown.vue";
import Skeleton from "./Skeleton.vue";
import UiSegmented from "./UiSegmented.vue";
import UiSelect from "./UiSelect.vue";
import VirtualList from "./VirtualList.vue";

/**
 * 进化: what changed how omem works, from every source, as one list (src/agents/evolution.ts) —
 * who made or proposed it, what it changed, what will differ, and its state, with 撤回 / 采纳 / 不要
 * on the row. A row opens to why (the runs behind it), the replays that tried it, and the link to
 * the full comparison. `profile` / `skill` narrow the same list to that one; `short` is how it sits
 * inside that profile's or skill's own page: a few rows, no filters, a link to the full page.
 */
type State = "applied" | "pending" | "undone" | "auto-undone" | "expired" | "rejected";
type Action = "undo" | "adopt" | "reject";
type Entry = {
  id: string; at: string; by: { key: string; name: string }; object: { type: string; label: string; name: string; link: string | null };
  effect: string; reason: string | null; state: State; actions: Action[]; daysLeft: number | null; compare: string | null; runs: string[]; tally: { wins: number; losses: number } | null;
};
type Detail = {
  proposal: { kind: "prompt" | "skill" | "settings"; target: string; content: Record<string, unknown>; current: string | null } | null;
  runs: { id: string; title: string; kind: string }[];
  replays: { id: string; at: string; axis: string; verdict: string | null; question: string; baseRunId: string; baselineRunId: string | null; armRunId: string | null; reason: string | null }[];
};

const props = defineProps<{ profile?: string; skill?: string; short?: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const narrowed = computed(() => !!props.short);
/** Rows shown inside a profile's or a skill's page; the rest is on the full page. */
const SHORT = 6;

const days = ref<30 | 90 | 0>(30);
const loading = ref(true);
const error = ref("");
const entries = ref<Entry[]>([]);
const summary = ref({ applied: 0, undone: 0, pending: 0 });
let seq = 0;
async function load() {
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

const byFilter = ref("");
const typeFilter = ref("");
const stateFilter = ref<"" | "applied" | "pending" | "undone" | "closed">("");
const distinct = (pick: (e: Entry) => [string, string]) => [...new Map(entries.value.map(pick)).entries()].map(([value, label]) => ({ value, label }));
const byOptions = computed(() => [{ value: "", label: "所有来源" }, ...distinct((e) => [e.by.key, e.by.name])]);
const typeOptions = computed(() => [{ value: "", label: "所有对象" }, ...distinct((e) => [e.object.type, e.object.label])]);
const stateOptions = [{ value: "", label: "全部" }, { value: "applied", label: "已生效" }, { value: "pending", label: "等你定" }, { value: "undone", label: "已撤回" }, { value: "closed", label: "没采用" }] as const;
const inState = (e: Entry) => !stateFilter.value || (stateFilter.value === "undone" ? e.state === "undone" || e.state === "auto-undone" : stateFilter.value === "closed" ? e.state === "expired" || e.state === "rejected" : e.state === stateFilter.value);
const shown = computed(() => {
  const list = entries.value.filter((e) => (!byFilter.value || e.by.key === byFilter.value) && (!typeFilter.value || e.object.type === typeFilter.value) && inState(e));
  return narrowed.value ? list.slice(0, SHORT) : list;
});
const more = computed(() => (narrowed.value ? Math.max(entries.value.length - SHORT, 0) : 0));
const fullLink = computed(() => ({ path: "/agents", query: { tab: "evolution", ...(props.profile ? { profile: props.profile } : {}), ...(props.skill ? { skill: props.skill } : {}) } }));

const STATE: Record<State, { text: string; tone: string }> = {
  applied: { text: "已生效", tone: "ok" }, pending: { text: "等你定", tone: "accent" }, undone: { text: "已撤回", tone: "" },
  "auto-undone": { text: "自动撤回", tone: "warn" }, expired: { text: "已过期", tone: "" }, rejected: { text: "没采用", tone: "" },
};
const ACTION: Record<Action, string> = { undo: "撤回", adopt: "采纳", reject: "不要" };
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
async function act(e: Entry, action: Action) {
  if (action === "undo" && !(await confirmDialog(`撤回这次改动？`, { message: `${e.object.label}「${e.object.name}」会恢复到改动之前。`, okText: "撤回", danger: true }))) return;
  acting.value = e.id;
  try {
    await post(`/api/evolution/${encodeURIComponent(e.id)}/${action}`);
    toast(action === "undo" ? "已撤回" : action === "adopt" ? "已采纳" : "已记下，不再提同样的", "ok");
    details.value = new Map([...details.value].filter(([k]) => k !== e.id));
    await load();
    emit("changed");
  } catch (err) {
    toast((err as Error).message, "error");
  } finally {
    acting.value = "";
  }
}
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
    <VirtualList v-else :items="shown" :item-key="(e) => e.id" :estimate="76">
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
              </div>
              <p class="effect" :class="{ clamp: !open.has(e.id) }">{{ open.has(e.id) ? e.effect : e.effect.replace(/\s*\n+\s*/g, " ") }}</p>
            </div>
            <div v-if="e.actions.length" class="acts">
              <button v-for="a in e.actions" :key="a" class="btn sm" :class="a === 'adopt' ? 'primary' : 'ghost'" :disabled="acting === e.id" @click="act(e, a)">{{ ACTION[a] }}</button>
            </div>
          </div>
          <div v-if="open.has(e.id)" class="more small">
            <p v-if="e.reason" class="why"><span class="muted">为什么：</span>{{ e.reason }}</p>
            <Skeleton v-if="details.get(e.id) === 'loading'" variant="lines" :rows="2" />
            <p v-else-if="detailError(e)" class="muted">{{ detailError(e) }}</p>
            <template v-else-if="detailOf(e)">
              <p v-if="detailOf(e)!.runs.length" class="refs"><span class="muted">来自：</span><router-link v-for="r in detailOf(e)!.runs" :key="r.id" :to="`/runs/${r.id}`">{{ r.title || r.id }}</router-link></p>
              <template v-if="detailOf(e)!.proposal">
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
                  </span>
                  <span v-if="r.reason" class="muted reason">{{ r.reason }}</span>
                </div>
              </div>
              <p v-else-if="e.object.type === 'skill'" class="muted">还没有回放验证过这条。</p>
            </template>
            <p class="refs">
              <router-link v-if="e.compare" :to="e.compare.slice(1)">看完整对照</router-link>
              <router-link v-if="e.object.link" :to="e.object.link.slice(1)">看现在的{{ e.object.label }}</router-link>
            </p>
          </div>
        </article>
      </template>
    </VirtualList>
    <p v-if="more" class="small"><router-link :to="fullLink">还有 {{ more }} 条，去「进化」页看全部</router-link></p>
    <p v-else-if="narrowed && entries.length" class="small"><router-link :to="fullLink">在「进化」页看</router-link></p>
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
.body { min-width: 0; overflow-wrap: anywhere; }
.body summary { cursor: pointer; color: var(--ink-2); }
.plain { margin: 0; padding-left: 18px; }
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
  .line { flex-wrap: wrap; }
  .acts { margin-left: 23px; }
  .filters .spacer { display: none; }
}
</style>

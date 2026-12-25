<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { get, post, put } from "../../../../api";
import { confirmDialog, promptDialog } from "../../../../lib/dialog";
import { ownerCalled } from "../../../../lib/owner-name";
import { state, toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import DecisionPlanHistory from "./DecisionPlanHistory.vue";
import DecisionPlanMain from "./DecisionPlanMain.vue";
import {
  DISABLED_IN, MAX_QUESTIONS, PLAN_TASKS, QUESTION_MAX, SCOPE_WORD, choiceLabel, combineOptions, contextLabel, draftFrom, editedIn, emptyPatch,
  isPlanTask, mainOf, memberTask, originOf, ownLayer, patchFrom, planTask, replayText, transitionRows,
  type DisabledQuestion, type Draft, type DraftQuestion, type PlanVersion, type PlanView, type Replay, type Scope,
} from "../../lib/decision-plan";
import { DECISION_SCENES, type DecisionScene } from "../../../../../../src/kernel/asks/decision-scenes";

/**
 * 设置 → 后端与模型 → 决策 → 判断方案（`/api/ai/decision/plans`，src/kernel/asks/plans/）：助手在几处自己拿主意之前先问决策模型的
 * 几道题、怎么定结论、带多少背景。顶上选是哪一处（地址里的 `task=` 可以直接指定），下面的题、草稿、影响、历史和撤回都按选中的任务。
 * 本人改全局或某个群，成员只改自己的那一层（加题、改自己加的、停用没锁的、恢复自己停用的），每个任务一层。
 * 成员从账号页进来（`member`）。改动先留在草稿里，“先看影响”按最近 7 天的判断重算，保存时服务端再算一遍并写成新的一版。
 *
 * 谁算本人和服务端一致：实例的主人（`role === "owner"`），不看 `settings.manage`；没登录的本机访问也是本人。
 */
const props = defineProps<{ member?: boolean }>();
const route = useRoute();
const owner = computed(() => !props.member && (!state.me || state.me.role === "owner"));
const ownerName = computed(() => ownerCalled(state.me));
const scope = ref<Scope>(owner.value ? "global" : "mine");

// ---------------------------------------------------------------- which task
/** 成员（和账号页）只有能按人改的任务；后台通知那一份只有本人的全局一层。所属模块关了的不列。 */
const available = ref<string[] | null>(null);
const offered = (t: unknown): t is string => (owner.value ? isPlanTask(t) : memberTask(t)) && (!available.value || available.value.includes(t as string));
const TASKS = computed(() => PLAN_TASKS.filter((t) => offered(t.value)));
const task = ref(offered(route.query.task) ? route.query.task : PLAN_TASKS[0].value);
onMounted(() => void get<{ task: string }[]>("/api/ai/decision/plans/tasks").then((r) => {
  available.value = r.map((t) => t.task);
  if (!offered(task.value) && TASKS.value.length) task.value = TASKS.value[0].value;
}).catch(() => {}));
const info = computed(() => planTask(task.value));
const COMBINE = computed(() => combineOptions(task.value));
/** 换任务会丢掉草稿：有没保存的改动先问。只有全局一层的任务把“某个群”换回全局。 */
async function pickTask(next: string) {
  if (next === task.value) return;
  if (dirty.value && !(await confirmDialog("丢掉没保存的改动？", {
    message: `「${info.value.label}」的草稿还没保存，换到「${planTask(next).label}」会丢掉。`, okText: "丢掉并切换", danger: true,
  }))) return;
  if (!planTask(next).perChat && scope.value === "chat") scope.value = "global";
  if (!planTask(next).spaces && scope.value === "space") scope.value = owner.value ? "global" : "mine";
  task.value = next;
}
// A link to another task while the card is open (the settings page stays mounted).
watch(() => route.query.task, (t) => {
  if (offered(t)) void pickTask(t);
});

// ---------------------------------------------------------------- chats to pick from
type ChatSource = { id: string; title: string; meta?: { chatId?: string } | null; uri: string };
const chats = ref<{ value: string; label: string; key: string; hint?: string }[]>([]);
const chat = ref("");
const typedChat = ref("");
onMounted(() => {
  if (owner.value) void get<{ sources: ChatSource[] }>("/api/sources?kind=chat&limit=300").then((r) => {
    const seen = new Set<string>();
    chats.value = r.sources.flatMap((s) => {
      const key = typeof s.meta?.chatId === "string" ? s.meta.chatId : s.uri.slice(s.uri.indexOf(":") + 1);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ value: s.id, label: s.title || key, key }];
    });
  }).catch(() => {});
  if (owner.value) void get<{ id: string; name: string }[]>("/api/users").then((u) => (users.value = Object.fromEntries(u.map((x) => [x.id, x.name])))).catch(() => {});
});
const chatName = (key: string) => chats.value.find((c) => c.key === key || c.value === key)?.label ?? key;
function useTypedChat() {
  const v = typedChat.value.trim();
  if (v) chat.value = v;
}

// ---------------------------------------------------------------- spaces whose own questions one may set
const spaces = computed(() => state.spaces.filter((s) => s.kind !== "personal" && s.kind !== "worktree" && (owner.value || state.me?.manages?.includes(s.id))).map((s) => ({ value: s.id, label: s.name })));
const space = ref("");
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
/** 能选哪几层；只有一层时不出切换。 */
const scopes = computed((): { value: Scope; label: string }[] => {
  if (info.value.globalOnly) return [];
  const base: { value: Scope; label: string } = owner.value ? { value: "global", label: "全局" } : { value: "mine", label: "你自己" };
  if (info.value.spaces) return spaces.value.length ? [base, { value: "space", label: "某个空间" }] : [];
  return owner.value && info.value.perChat ? [base, { value: "chat", label: "某个群" }] : [];
});
/** 现在看的是哪个群或空间，拼进地址和请求。 */
const target = computed((): Record<string, string> => (scope.value === "chat" ? { chat: chat.value } : scope.value === "space" ? { space: space.value } : {}));

// ---------------------------------------------------------------- load
const view = ref<PlanView | null>(null);
const loading = ref(false);
const loadError = ref("");
let seq = 0;
const query = computed(() => {
  const entries = Object.entries(target.value);
  return entries.every(([, v]) => v) ? entries.map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join("") : null;
});
async function load() {
  const request = ++seq;
  view.value = null;
  replay.value = null;
  saveError.value = "";
  loadError.value = "";
  if (query.value === null) return;
  loading.value = true;
  try {
    const r = await get<PlanView>(`/api/ai/decision/plans?task=${task.value}${query.value}`);
    if (request === seq) show(r);
  } catch (e) {
    if (request === seq) loadError.value = (e as Error).message;
  } finally {
    if (request === seq) loading.value = false;
  }
}
/** 保存和撤回的回应里没有历史：再取一次，留着刚算出的影响。 */
async function refresh(request: number) {
  const r = await get<PlanView>(`/api/ai/decision/plans?task=${task.value}${query.value ?? ""}`).catch(() => null);
  if (r && request === seq) show(r);
}
watch([task, scope, chat, space], () => void load());
onMounted(load);

const draft = ref<Draft | null>(null);
const editing = ref<string | null>(null);
/** 草稿换了一份（载入、保存、放弃）就重画主问题那一块，收起它的编辑框。 */
const drafted = ref(0);
function show(r: PlanView) {
  view.value = { plan: r.plan, layers: r.layers, locked: r.locked, disabled: r.disabled ?? view.value?.disabled ?? [], history: r.history ?? view.value?.history ?? [] };
  draft.value = draftFrom(view.value, scope.value);
  editing.value = null;
  drafted.value++;
}
function reset() {
  if (!view.value) return;
  draft.value = draftFrom(view.value, scope.value);
  editing.value = null;
  drafted.value++;
  replay.value = null;
  saveError.value = "";
}
const diff = computed(() => (view.value && draft.value ? patchFrom(view.value, scope.value, draft.value) : null));
const dirty = computed(() => !!diff.value && (!!diff.value.error || !emptyPatch(diff.value.patch)));
// A preview is about one draft: once it changes, the numbers no longer hold.
watch(() => JSON.stringify(diff.value?.patch), () => {
  if (replay.value?.preview) replay.value = null;
});

// ---------------------------------------------------------------- what may be changed here
const layers = computed(() => view.value?.layers ?? []);
const mineLayer = computed(() => (view.value ? ownLayer(view.value, scope.value) : undefined));
/** Locks from layers under this one (the global one, seen from a chat): shown, not changed here. */
const inheritedLocks = computed(() => new Set(view.value?.locked.filter((id) => !(mineLayer.value?.patch.locked ?? []).includes(id)) ?? []));
const isLocked = (id: string) => !!draft.value?.locked.includes(id) || inheritedLocks.value.has(id);
const addedHere = (id: string) => !!mineLayer.value?.patch.add?.some((q) => q.id === id);
/** 有主问题的方案：主问题和它的几种结论；几道题合起来算的方案两者都是空的。 */
const mainId = computed(() => (view.value ? mainOf(view.value.plan) : null));
const order = computed(() => (view.value?.plan.combine.mode === "choice" ? view.value.plan.combine.order : []));
/** 加的题答是时能选的结论。合起来算的方案除了一起算，只能选“就不做”。 */
const picks = computed(() => (mainId.value ? order.value.map((id) => ({ value: id, label: choiceLabel(task.value, id) }))
  : [{ value: "", label: "和别的题一起算" }, { value: "no", label: choiceLabel(task.value, "no") }]));
const sceneRule = computed(() => DECISION_SCENES[view.value?.plan.scene?.name as DecisionScene]);
const mainQ = computed(() => draft.value?.questions.find((q) => q.id === mainId.value) ?? null);
const listed = computed(() => draft.value?.questions.filter((q) => q.id !== mainId.value) ?? []);
// 成员能改没锁的主问题（服务端 preparePlanChange），别的题只能改自己加的。
// 空间这一层只改自己加的；锁对空间管理者也开放。
const canEdit = (q: DraftQuestion) => q.added || addedHere(q.id) || (scope.value !== "space" && (owner.value || (q.id === mainId.value && !isLocked(q.id))));
const canDisable = (q: DraftQuestion) => q.id !== mainId.value && (q.added || (scope.value === "space" ? addedHere(q.id) : owner.value || !view.value?.locked.includes(q.id)));
/** 只有本人一层的任务不用锁：锁是挡成员的。 */
const canLock = computed(() => (scope.value === "space" || (owner.value && scope.value !== "mine")) && !info.value.globalOnly);
function toggleLock(id: string) {
  const d = draft.value!;
  d.locked = d.locked.includes(id) ? d.locked.filter((x) => x !== id) : [...d.locked, id];
}
function toggleOff(q: DraftQuestion) {
  if (q.added) {
    draft.value!.questions = draft.value!.questions.filter((x) => x !== q);
    return;
  }
  q.off = !q.off;
  if (q.off && editing.value === q.id) editing.value = null;
}
const liveCount = computed(() => (draft.value ? draft.value.questions.filter((q) => !q.off).length + draft.value.enable.length : 0));
const disabled = computed(() => view.value?.disabled ?? []);
const enabling = (d: DisabledQuestion) => !!draft.value?.enable.includes(d.id);
function toggleEnable(d: DisabledQuestion) {
  const dr = draft.value!;
  dr.enable = enabling(d) ? dr.enable.filter((x) => x !== d.id) : [...dr.enable, d.id];
}
/** 恢复不了时说谁能：成员只能恢复自己停用的，别处停用的找本人。 */
const enableHint = (d: DisabledQuestion) => (d.disabledIn === "member" ? "你停用的" : `只有${ownerName.value}能恢复`);

// ---------------------------------------------------------------- add a question
const blank = () => ({ instructions: "", weight: "", pick: "" });
/** 题的 id 由页面取，不用人填。 */
function freshId(taken: Set<string>) {
  for (let n = 1; ; n++) if (!taken.has(`q${n}`)) return `q${n}`;
}
const fresh = ref(blank());
const freshError = ref("");
function addQuestion() {
  const d = draft.value!;
  const id = freshId(new Set([...d.questions, ...disabled.value, ...layers.value.flatMap((l) => l.patch.add ?? [])].map((q) => q.id)));
  const text = fresh.value.instructions.trim();
  freshError.value = "";
  if (!text) return void (freshError.value = "写一句能用“是 / 否”答的话");
  if (liveCount.value >= MAX_QUESTIONS) return void (freshError.value = `最多 ${MAX_QUESTIONS} 道题，先停用一道`);
  if (mainId.value && !fresh.value.pick) return void (freshError.value = "选答是时怎么处理");
  d.questions.push({
    id, instructions: text, weight: mainId.value ? "" : fresh.value.weight.trim(), added: true, off: false,
    ...(fresh.value.pick ? { pick: fresh.value.pick } : {}),
  });
  fresh.value = blank();
}

// ---------------------------------------------------------------- preview, save, revert
const replay = ref<(Replay & { preview: boolean }) | null>(null);
const busy = ref<"" | "replay" | "save" | "revert">("");
const saveError = ref("");
const body = () => ({ task: task.value, scope: scope.value, ...target.value, ...diff.value!.patch });
function ready() {
  if (diff.value?.error) return void (saveError.value = diff.value.error);
  saveError.value = "";
  return true;
}
async function preview() {
  if (!ready()) return;
  const request = seq;
  busy.value = "replay";
  try {
    const r = await post<Replay>("/api/ai/decision/plans/replay", body());
    if (request === seq) replay.value = { ...r, preview: true };
  } catch (e) {
    if (request === seq) saveError.value = (e as Error).message;
  } finally {
    busy.value = "";
  }
}
async function save() {
  if (!ready()) return;
  if (!draft.value!.reason.trim()) return void (saveError.value = "写一句为什么改，之后看历史时用得上");
  const request = seq;
  busy.value = "save";
  try {
    const r = await put<PlanView & { replay: Replay }>("/api/ai/decision/plans", { ...body(), reason: draft.value!.reason.trim() });
    if (request !== seq) return;
    show(r);
    replay.value = { ...r.replay, preview: false };
    toast("已保存判断方案", "ok");
    void refresh(request);
  } catch (e) {
    if (request === seq) saveError.value = (e as Error).message;
  } finally {
    busy.value = "";
  }
}
async function revert() {
  const l = mineLayer.value;
  if (!l) return;
  const why = await promptDialog("撤回这一版", {
    message: `${l.replaces ? "恢复成它替换掉的上一版" : "这一层回到没改过的样子"}。原因会记进审计。`,
    placeholder: "为什么撤回（可不填）", okText: "撤回", danger: true,
  });
  if (why === null) return;
  const request = seq;
  busy.value = "revert";
  try {
    const r = await post<PlanView>("/api/ai/decision/plans/revert", { task: task.value, scope: scope.value, ...target.value, reason: why.trim() || "在设置页撤回" });
    if (request === seq) show(r);
    toast("已撤回", "ok");
    void refresh(request);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = "";
  }
}

// ---------------------------------------------------------------- reading
const users = ref<Record<string, string>>({});
const whoName = (id: string) => (id === state.me?.id || (!state.me && id === "owner") ? "你" : users.value[id] ?? (id === "owner" ? ownerName.value : "别人"));
const versionWhere = (v: PlanVersion) => (v.scope === "chat" ? `群「${chatName(v.scope_id)}」` : v.scope === "space" ? `空间「${spaceName(v.scope_id)}」` : SCOPE_WORD[v.scope]);
const history = computed(() => view.value?.history ?? []);
const missedLink = (group: string) => ({ path: "/decisions", query: { task: task.value, label: "needed", range: "7d", group } });
const thresholdHint = computed(() => (draft.value?.mode === "score" ? `各题“是”的把握乘权重加起来，到这个数就${info.value.act}` : `0–1：每题的把握低于它算拿不准；“任一”时拿不准也${info.value.act}`));
const contextTotal = computed(() => Object.values(draft.value?.context ?? {}).reduce((s, v) => s + (Number(v) || 0), 0));
/** 背景各块按方案自己的键排，null（不限）的只读。 */
const contextRows = computed(() => Object.entries(view.value?.plan.context ?? {}).map(([key, limit]) => ({ key, label: contextLabel(task.value, key), unlimited: limit === null })));
watch(task, () => {
  fresh.value = blank();
  freshError.value = "";
});
const transitions = computed(() => (replay.value ? transitionRows(replay.value, task.value) : []));
</script>

<template>
  <div :id="member ? 'my-decision-plan' : 'set-decision-plan'" class="card pad stack plan-card">
    <div v-if="!member" class="section-title">判断方案</div>
    <HelpText v-if="!member">助手要不要来问你、要不要替你记、要不要推给你，都先由决策模型答几道题。哪类不想要、哪类一定要，给对应的那一处加一道题就行，也可以在对话里直接跟助手说。改动先留在这里，看过影响再保存。</HelpText>

    <div class="tasks" role="group" aria-label="哪一处的判断">
      <button
        v-for="t in TASKS" :key="t.value" type="button" class="task" :class="{ on: t.value === task }" :aria-pressed="t.value === task"
        @click="void pickTask(t.value)"
      >
        <span class="task-name">{{ t.label }}</span>
        <span v-if="t.outcomes" class="task-line">{{ Object.values(t.outcomes).join(" / ") }}</span>
      </button>
    </div>

    <p class="small about">{{ info.about }}</p>

    <div class="row wrap scope-row">
      <span v-if="info.globalOnly" class="small muted">这是你自己的通知，只有全局一层，不按群分，成员看不到。</span>
      <UiSegmented v-else-if="scopes.length" v-model="scope" size="sm" aria-label="改哪一层" :options="scopes" />
      <span v-if="!owner && scope === 'mine'" class="small muted">你的改动只影响为你做的判断；锁住的题你停用不了。</span>
      <UiSelect v-if="scope === 'space'" :model-value="space" size="sm" width="240px" placeholder="选一个空间…" :options="spaces" :search-at="8" aria-label="选一个空间" @change="(v) => (space = v as string)" />
      <template v-if="scope === 'chat'">
        <UiSelect :model-value="chat" size="sm" width="240px" placeholder="选一个群…" :options="chats" :search-at="8" aria-label="选一个群" @change="(v) => (chat = v as string)" />
        <input v-model="typedChat" class="input sm mono chat-input" placeholder="或填会话 id / 材料 id" aria-label="会话 id 或材料 id" @keydown.enter.prevent="useTypedChat" />
        <button class="btn ghost sm" type="button" :disabled="!typedChat.trim()" @click="useTypedChat">打开</button>
      </template>
    </div>

    <p v-if="info.spaces" class="small muted">空间里加的题只管要移到这个空间的文档。</p>
    <p v-if="scope === 'chat' && !chat" class="small muted">选一个群，看它现在按哪些题判断。{{ info.chatNote }}</p>
    <p v-else-if="scope === 'space' && !space" class="small muted">选一个空间，看归到它的文档按哪些题判断。</p>
    <Skeleton v-else-if="loading" variant="lines" :rows="5" />
    <p v-else-if="loadError" class="small bad" role="alert">{{ loadError }} <button class="btn ghost sm" type="button" @click="load">重试</button></p>
    <template v-else-if="view && draft">
      <DecisionPlanMain
        :key="drafted"
        v-if="mainQ" :q="mainQ" :task="task" :order="order" :origin="originOf(mainQ.id, layers, owner).text" :edited="editedIn(mainQ.id, layers).length > 0"
        :can-edit="canEdit(mainQ)" :can-lock="canLock" :locked="draft.locked.includes(mainQ.id)" :inherited-lock="inheritedLocks.has(mainQ.id)"
        @lock="toggleLock(mainQ.id)"
      />
      <p v-if="mainQ" class="small muted">先由主问题定结论。你加的题有把握答“是”时，按你给这道题选的结论处理；几道题同时答“是”又不一样，取后面那种（{{ choiceLabel(task, order[order.length - 1]) }}）。</p>
      <ul class="questions" :aria-label="mainQ ? '加的题' : '题目'">
        <li v-for="q in listed" :key="q.id" class="q" :class="{ off: q.off, fresh: q.added }">
          <div class="q-head">
            <code class="qid">{{ q.id }}</code>
            <span v-if="q.added" class="badge accent">新加</span>
            <span v-else class="badge">{{ originOf(q.id, layers, owner).text }}</span>
            <span v-if="!q.added && editedIn(q.id, layers).length" class="small muted">改过问法</span>
            <span v-if="isLocked(q.id)" class="lock small" :title="inheritedLocks.has(q.id) ? '全局锁住的，成员不能停用' : '锁住了，成员不能停用'"><Icon name="lock" :size="12" />锁住</span>
            <span v-if="q.off" class="small warn">保存后停用</span>
            <span class="spacer" />
            <span v-if="draft.mode === 'score' && !q.off && editing !== q.id" class="small muted">权重 {{ q.weight || "1" }}</span>
            <button v-if="canEdit(q) && !q.off" class="btn ghost sm" type="button" :aria-expanded="editing === q.id" @click="editing = editing === q.id ? null : q.id">{{ editing === q.id ? "收起" : "改" }}</button>
            <button v-if="canLock && !q.off && !inheritedLocks.has(q.id)" class="btn ghost sm" type="button" @click="toggleLock(q.id)">{{ draft.locked.includes(q.id) ? "解锁" : "锁住" }}</button>
            <button v-if="canDisable(q)" class="btn ghost sm" type="button" :disabled="!q.off && liveCount <= 1" @click="toggleOff(q)">{{ q.added ? "去掉" : q.off ? "不停用了" : "停用" }}</button>
          </div>
          <p v-if="editing !== q.id" class="q-text">{{ q.instructions }}</p>
          <div v-else class="q-edit">
            <textarea v-model="q.instructions" class="textarea" rows="3" :maxlength="QUESTION_MAX" :aria-label="`题「${q.id}」的问法`" />
            <div class="row wrap">
              <span class="small" :class="q.instructions.trim().length > QUESTION_MAX ? 'warn' : 'muted'">{{ q.instructions.trim().length }} / {{ QUESTION_MAX }}</span>
              <span class="spacer" />
              <label v-if="!mainId" class="small muted weight">权重 <input v-model="q.weight" class="input sm set-num" inputmode="decimal" placeholder="1" :aria-label="`题「${q.id}」的权重`" /></label>
            </div>
          </div>
          <p v-if="q.aside && !q.off" class="small muted">附带问的：选项按每一批列出，答案只给细读的模型当提示，不改上面的结论。</p>
          <div v-else-if="(mainId || (info.outcomes && (q.pick || q.added))) && !q.off" class="row wrap floor">
            <span class="small muted">答是就</span>
            <UiSelect v-if="q.added || (mainId && editing === q.id)" :model-value="q.pick ?? ''" size="sm" width="170px" :options="picks" placeholder="选一种…" :aria-label="`题「${q.id}」答是时怎么处理`" @change="(v) => (q.pick = v as string)" />
            <span v-else class="small">{{ choiceLabel(task, q.pick ?? "") }}</span>
          </div>
        </li>
        <li v-for="d in disabled" :key="`off-${d.id}`" class="q" :class="{ off: !enabling(d), back: enabling(d) }">
          <div class="q-head">
            <code class="qid">{{ d.id }}</code>
            <span class="badge">{{ DISABLED_IN[d.disabledIn] }}</span>
            <span v-if="enabling(d)" class="small good">保存后恢复</span>
            <span class="spacer" />
            <span v-if="draft.mode === 'score' && enabling(d)" class="small muted">权重 {{ d.weight ?? "1" }}</span>
            <button v-if="d.canEnable" class="btn ghost sm" type="button" :disabled="!enabling(d) && liveCount >= MAX_QUESTIONS" :title="!enabling(d) && liveCount >= MAX_QUESTIONS ? `最多 ${MAX_QUESTIONS} 道题，先停用一道` : undefined" @click="toggleEnable(d)">{{ enabling(d) ? "不恢复了" : "恢复" }}</button>
            <span v-else class="small muted">{{ enableHint(d) }}</span>
          </div>
          <p class="q-text">{{ d.instructions }}</p>
        </li>
      </ul>

      <details class="add" :open="!!fresh.instructions || !listed.length">
        <summary class="small"><Icon name="plus" :size="13" />加一道题<span class="muted">（现在 {{ liveCount }} / {{ MAX_QUESTIONS }}）</span></summary>
        <div class="add-body">
          <textarea v-model="fresh.instructions" class="textarea" rows="2" :maxlength="QUESTION_MAX" :placeholder="`例如：${info.example}`" aria-label="新题的问法" />
          <div v-if="info.outcomes" class="row wrap add-row">
            <span class="small muted">答是就</span>
            <UiSelect :model-value="fresh.pick" size="sm" width="170px" :options="picks" placeholder="选一种…" aria-label="新题答是时怎么处理" @change="(v) => (fresh.pick = v as string)" />
            <label v-if="draft.mode === 'score' && !fresh.pick" class="small muted weight">权重 <input v-model="fresh.weight" class="input sm set-num" inputmode="decimal" placeholder="1" aria-label="新题的权重（可不填）" /></label>
          </div>
          <div class="row wrap">
            <span class="small muted">{{ fresh.instructions.trim().length }} / {{ QUESTION_MAX }} · 用“是 / 否”能答的问法</span>
            <span class="spacer" />
            <button class="btn ghost sm" type="button" :disabled="liveCount >= MAX_QUESTIONS" @click="addQuestion">加进草稿</button>
          </div>
          <p v-if="freshError" class="small bad" role="alert">{{ freshError }}</p>
        </div>
      </details>

      <div v-if="mainId" class="combine">
        <!-- 成员能自己定的那几处由账号页放进来（MyThresholds）；放不进来的写现在按多少、谁定的。 -->
        <slot name="threshold" :task="task">
          <div class="sub small"><strong>门槛 {{ view.plan.combine.threshold }}</strong></div>
          <p class="small muted">主问题答“{{ choiceLabel(task, sceneRule?.risky ?? order[0]) }}”的把握不到它，就按“{{ choiceLabel(task, sceneRule?.cautious ?? order[1]) }}”；加的题答“是”的把握到它才算数。{{ owner ? "门槛在下面“决策门槛与结果”里按场景改。" : `门槛由${ownerName}定。` }}</p>
        </slot>
      </div>
      <div v-else-if="info.spaces" class="combine">
        <label v-if="scope === 'global'" class="row thr"><span class="small">门槛</span><input v-model="draft.threshold" class="input sm set-num" inputmode="decimal" aria-label="门槛" /><span class="small muted grow">0–1：答“是”或“否”的把握到它才算数</span></label>
        <p v-else class="small muted">门槛 {{ draft.threshold }}，由{{ ownerName }}定。</p>
      </div>
      <div v-else class="combine">
        <div class="sub small"><strong>怎么合起来算</strong></div>
        <template v-if="scope !== 'mine'">
          <div class="seg"><UiSegmented v-model="draft.mode" size="sm" aria-label="怎么合起来算" :options="COMBINE" /></div>
          <label class="row thr"><span class="small">门槛</span><input v-model="draft.threshold" class="input sm set-num" inputmode="decimal" aria-label="门槛" /><span class="small muted grow">{{ thresholdHint }}</span></label>
        </template>
        <p v-else class="small">{{ COMBINE.find((c) => c.value === draft!.mode)?.label }}，门槛 {{ draft.threshold }}</p>
      </div>

      <div v-if="contextRows.length" class="context">
        <div class="sub small"><strong>给模型的背景</strong><span class="muted"> · 每块最多几个字<template v-if="info.capped">，合计 {{ contextTotal }} 字，最多给 {{ view.plan.contextLimit ?? 3000 }} 字</template><template v-else>，正文按每份新材料算</template></span></div>
        <div class="ctx-grid">
          <template v-for="c in contextRows" :key="c.key">
            <div v-if="c.unlimited" class="ctx" :title="`${c.label}整块都给，不截`">
              <span class="small">{{ c.label }}</span>
              <span class="small muted">不限</span>
            </div>
            <label v-else class="ctx">
              <span class="small">{{ c.label }}</span>
              <input v-if="scope !== 'mine'" v-model="draft.context[c.key]" class="input sm set-num" inputmode="numeric" :aria-label="`${c.label}的字数上限`" />
              <span v-else class="small muted">{{ draft.context[c.key] }} 字</span>
            </label>
          </template>
        </div>
        <p v-if="contextRows.some((c) => c.unlimited)" class="small muted">“不限”的几块整块交给模型，这里不改。</p>
      </div>

      <div v-if="dirty || replay" class="savebar" role="status">
        <template v-if="dirty">
          <input v-model="draft.reason" class="input sm grow reason" maxlength="200" placeholder="为什么改（必填）" aria-label="为什么改" />
          <div class="row wrap acts">
            <button class="btn ghost sm" type="button" :disabled="!!busy" @click="reset">放弃</button>
            <button v-if="!info.spaces" class="btn ghost sm" type="button" :disabled="!!busy" @click="preview">{{ busy === "replay" ? "在算…" : "先看影响" }}</button>
            <button class="btn primary sm" type="button" :disabled="!!busy" @click="save">{{ busy === "save" ? "保存中…" : "保存" }}</button>
          </div>
        </template>
        <div v-if="replay && !info.spaces" class="impact">
          <p class="small"><strong>{{ replay.preview ? "如果这样改" : "已保存" }}：</strong>{{ replayText(replay, task) }}</p>
          <ul v-if="transitions.length" class="moves" aria-label="结论会怎么变">
            <li v-for="t in transitions" :key="t.key" class="small">{{ t.text }}</li>
          </ul>
          <p v-if="replay.missedGroups?.length" class="small">
            抽查漏看过的：<template v-for="(g, i) in replay.missedGroups" :key="g"><span v-if="i"> · </span><router-link :to="missedLink(g)">第 {{ i + 1 }} {{ info.unit }}</router-link></template>
          </p>
        </div>
        <p v-if="saveError" class="small bad" role="alert">{{ saveError }}</p>
      </div>

      <div class="history">
        <div class="sub small"><strong>修改记录</strong><span class="muted"> · {{ scope === "mine" ? "你自己这一层的" : scope === "chat" ? "全局和这个群的" : scope === "space" ? "这个空间的" : "全局的" }}最近 20 版</span></div>
        <p v-if="!history.length" class="small muted">{{ scope === "mine" ? "你还没改过自己的。" : layers.length ? "这一层还没改过。" : `还没改过，用的是内置的 ${view.plan.questions.length} 道题。` }}</p>
        <DecisionPlanHistory v-else :task="task" :history="history" :current="mineLayer?.id" :busy="!!busy" :where="versionWhere" :who="whoName" @revert="revert" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.bad {
  margin: 0;
  color: var(--danger);
  overflow-wrap: anywhere;
}
.warn {
  color: var(--warn);
}
.tasks {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
  min-width: 0;
}
.task {
  display: grid;
  gap: 2px;
  align-content: start;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  min-width: 0;
}
.task.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.task-name {
  font-size: 13.5px;
  font-weight: 600;
}
.task-line {
  font-size: 12.5px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.floor {
  gap: 6px;
  align-items: center;
}
.moves {
  margin: 2px 0 0;
  padding-left: 18px;
}
.scope-row {
  gap: 8px;
  align-items: center;
}
.chat-input {
  width: 200px;
  max-width: 100%;
}
.questions {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}
.q {
  display: grid;
  gap: 4px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.q.off .q-text,
.q.off .qid {
  color: var(--muted);
  text-decoration: line-through;
}
.q.fresh,
.q.back {
  box-shadow: inset 3px 0 0 var(--accent);
  padding-left: 10px;
}
.good {
  color: var(--ok);
}
.q-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.qid {
  font-size: 12.5px;
}
.lock {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--ink-2);
}
.q-text {
  margin: 0;
  font-size: 13.5px;
  overflow-wrap: anywhere;
}
.q-edit {
  display: grid;
  gap: 6px;
  min-width: 0;
}
.weight {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.add summary {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}
.add-body {
  display: grid;
  gap: 6px;
  padding-top: 8px;
  min-width: 0;
}
.add-row {
  gap: 8px;
  align-items: center;
}
.about {
  margin: 0;
  max-width: 68ch;
}
.combine,
.context,
.history {
  display: grid;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.combine > p {
  margin: 0;
}
.sub {
  overflow-wrap: anywhere;
}
.seg {
  display: flex;
  min-width: 0;
}
.thr {
  flex-wrap: wrap;
  gap: 4px 8px;
  align-items: center;
  min-width: 0;
}
.thr > :first-child {
  white-space: nowrap;
}
.thr .grow {
  flex: 1 1 200px;
  min-width: 0;
}
.ctx-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 6px 16px;
}
.ctx {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.savebar {
  position: sticky;
  bottom: 0;
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  z-index: 1;
  min-width: 0;
}
.savebar > .reason {
  width: 100%;
}
.acts {
  gap: 8px;
  justify-content: flex-end;
}
.impact {
  display: grid;
  gap: 2px;
}
.impact p {
  margin: 0;
}
</style>

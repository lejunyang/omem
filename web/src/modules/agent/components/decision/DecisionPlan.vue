<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../../api";
import { promptDialog } from "../../../../lib/dialog";
import { ownerCalled } from "../../../../lib/owner-name";
import { state, toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import DecisionPlanHistory from "./DecisionPlanHistory.vue";
import {
  COMBINE, DISABLED_IN, MAX_QUESTIONS, PLAN_TASK, SCOPE_WORD, contextLabel, draftFrom, editedIn, emptyPatch,
  originOf, ownLayer, patchFrom, replayText,
  type DisabledQuestion, type Draft, type DraftQuestion, type PlanVersion, type PlanView, type Replay, type Scope,
} from "../../lib/decision-plan";

/**
 * 设置 → 后端与模型 → 决策 → 精读轻判的题（`/api/ai/decision/plans`，src/kernel/asks/plans/）：新消息先问决策模型的
 * 几道题、怎么合起来算、带多少背景。本人改全局或某个群，成员只改自己的那一层（加题、改自己加的、停用没锁的、恢复自己停用的）。
 * 成员从账号页进来（`member`）。改动先留在草稿里，“先看影响”按最近 7 天的轻判重算，保存时服务端再算一遍并写成新的一版。
 *
 * 谁算本人和服务端一致：实例的主人（`role === "owner"`），不看 `settings.manage`；没登录的本机访问也是本人。
 */
const props = defineProps<{ member?: boolean }>();
const owner = computed(() => !props.member && (!state.me || state.me.role === "owner"));
const ownerName = computed(() => ownerCalled(state.me));
const scope = ref<Scope>(owner.value ? "global" : "mine");
const SCOPES = [{ value: "global" as Scope, label: "全局" }, { value: "chat" as Scope, label: "某个群" }];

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

// ---------------------------------------------------------------- load
const view = ref<PlanView | null>(null);
const loading = ref(false);
const loadError = ref("");
let seq = 0;
const query = computed(() => (scope.value === "chat" ? (chat.value ? `&chat=${encodeURIComponent(chat.value)}` : null) : ""));
async function load() {
  const request = ++seq;
  view.value = null;
  replay.value = null;
  saveError.value = "";
  loadError.value = "";
  if (query.value === null) return;
  loading.value = true;
  try {
    const r = await get<PlanView>(`/api/ai/decision/plans?task=${PLAN_TASK}${query.value}`);
    if (request === seq) show(r);
  } catch (e) {
    if (request === seq) loadError.value = (e as Error).message;
  } finally {
    if (request === seq) loading.value = false;
  }
}
/** 保存和撤回的回应里没有历史：再取一次，留着刚算出的影响。 */
async function refresh(request: number) {
  const r = await get<PlanView>(`/api/ai/decision/plans?task=${PLAN_TASK}${query.value ?? ""}`).catch(() => null);
  if (r && request === seq) show(r);
}
watch([scope, chat], () => void load());
onMounted(load);

const draft = ref<Draft | null>(null);
const editing = ref<string | null>(null);
function show(r: PlanView) {
  view.value = { plan: r.plan, layers: r.layers, locked: r.locked, disabled: r.disabled ?? view.value?.disabled ?? [], history: r.history ?? view.value?.history ?? [] };
  draft.value = draftFrom(view.value, scope.value);
  editing.value = null;
}
function reset() {
  if (!view.value) return;
  draft.value = draftFrom(view.value, scope.value);
  editing.value = null;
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
const canEdit = (q: DraftQuestion) => q.added || owner.value || addedHere(q.id);
const canDisable = (q: DraftQuestion) => owner.value || q.added || !view.value?.locked.includes(q.id);
const canLock = computed(() => owner.value && scope.value !== "mine");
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
const fresh = ref({ id: "", instructions: "", weight: "" });
const freshError = ref("");
function addQuestion() {
  const d = draft.value!;
  const id = fresh.value.id.trim();
  const text = fresh.value.instructions.trim();
  freshError.value = "";
  if (!id || !text) return void (freshError.value = "id 和问法都要填");
  if (!/^[\w-]{1,40}$/.test(id)) return void (freshError.value = "id 只用字母、数字、下划线或短横，最多 40 个");
  if (d.questions.some((q) => q.id === id) || disabled.value.some((q) => q.id === id)) return void (freshError.value = `已经有一道题叫「${id}」`);
  if (liveCount.value >= MAX_QUESTIONS) return void (freshError.value = `最多 ${MAX_QUESTIONS} 道题，先停用一道`);
  d.questions.push({ id, instructions: text, weight: fresh.value.weight.trim(), added: true, off: false });
  fresh.value = { id: "", instructions: "", weight: "" };
}

// ---------------------------------------------------------------- preview, save, revert
const replay = ref<(Replay & { preview: boolean }) | null>(null);
const busy = ref<"" | "replay" | "save" | "revert">("");
const saveError = ref("");
const body = () => ({ task: PLAN_TASK, scope: scope.value, ...(scope.value === "chat" ? { chat: chat.value } : {}), ...diff.value!.patch });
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
    const r = await post<PlanView>("/api/ai/decision/plans/revert", { task: PLAN_TASK, scope: scope.value, ...(scope.value === "chat" ? { chat: chat.value } : {}), reason: why.trim() || "在设置页撤回" });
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
const versionWhere = (v: PlanVersion) => (v.scope === "chat" ? `群「${chatName(v.scope_id)}」` : SCOPE_WORD[v.scope]);
const history = computed(() => view.value?.history ?? []);
const missedLink = (group: string) => ({ path: "/decisions", query: { task: PLAN_TASK, label: "needed", range: "7d", group } });
const thresholdHint = computed(() => (draft.value?.mode === "score" ? "各题“是”的把握乘权重加起来，到这个数就精读" : "0–1：每题的把握低于它算拿不准；“任一”时拿不准也读"));
const contextTotal = computed(() => Object.values(draft.value?.context ?? {}).reduce((s, v) => s + (Number(v) || 0), 0));
</script>

<template>
  <div :id="member ? 'my-decision-plan' : 'set-decision-plan'" class="card pad stack plan-card">
    <div v-if="!member" class="section-title">精读轻判的题</div>
    <HelpText v-if="!member">新消息攒成一批后，先让决策模型答这几道题，再决定精读还是跳过。改动先留在这里，看过影响再保存。</HelpText>

    <div class="row wrap scope-row">
      <UiSegmented v-if="owner" v-model="scope" size="sm" aria-label="改哪一层" :options="SCOPES" />
      <span v-else class="small muted">你的改动只影响为你做的精读；锁住的题只能由{{ ownerName }}改。</span>
      <template v-if="scope === 'chat'">
        <UiSelect :model-value="chat" size="sm" width="240px" placeholder="选一个群…" :options="chats" :search-at="8" aria-label="选一个群" @change="(v) => (chat = v as string)" />
        <input v-model="typedChat" class="input sm mono chat-input" placeholder="或填会话 id / 材料 id" aria-label="会话 id 或材料 id" @keydown.enter.prevent="useTypedChat" />
        <button class="btn ghost sm" type="button" :disabled="!typedChat.trim()" @click="useTypedChat">打开</button>
      </template>
    </div>

    <p v-if="scope === 'chat' && !chat" class="small muted">选一个群，看它现在按哪些题判断。这个群的改动只在这批消息全来自它时生效。</p>
    <Skeleton v-else-if="loading" variant="lines" :rows="5" />
    <p v-else-if="loadError" class="small bad" role="alert">{{ loadError }} <button class="btn ghost sm" type="button" @click="load">重试</button></p>
    <template v-else-if="view && draft">
      <ul class="questions" aria-label="题目">
        <li v-for="q in draft.questions" :key="q.id" class="q" :class="{ off: q.off, fresh: q.added }">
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
            <textarea v-model="q.instructions" class="textarea" rows="3" maxlength="200" :aria-label="`题「${q.id}」的问法`" />
            <div class="row wrap">
              <span class="small muted">{{ q.instructions.trim().length }} / 200</span>
              <span class="spacer" />
              <label class="small muted weight">权重 <input v-model="q.weight" class="input sm set-num" inputmode="decimal" placeholder="1" :aria-label="`题「${q.id}」的权重`" /></label>
            </div>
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

      <details class="add" :open="!!fresh.id || !!fresh.instructions">
        <summary class="small"><Icon name="plus" :size="13" />加一道题<span class="muted">（现在 {{ liveCount }} / {{ MAX_QUESTIONS }}）</span></summary>
        <div class="add-body">
          <div class="add-row">
            <input v-model="fresh.id" class="input sm mono" placeholder="id，比如 review" aria-label="新题的 id" maxlength="40" />
            <input v-model="fresh.weight" class="input sm set-num" inputmode="decimal" placeholder="权重" aria-label="新题的权重（可不填）" />
          </div>
          <textarea v-model="fresh.instructions" class="textarea" rows="2" maxlength="200" placeholder="新行里有没有人在等本人评审或确认？" aria-label="新题的问法" />
          <div class="row wrap">
            <span class="small muted">{{ fresh.instructions.trim().length }} / 200 · 用“是 / 否”能答的问法</span>
            <span class="spacer" />
            <button class="btn ghost sm" type="button" :disabled="liveCount >= MAX_QUESTIONS" @click="addQuestion">加进草稿</button>
          </div>
          <p v-if="freshError" class="small bad" role="alert">{{ freshError }}</p>
        </div>
      </details>

      <div class="combine">
        <div class="sub small"><strong>怎么合起来算</strong></div>
        <template v-if="scope !== 'mine'">
          <div class="seg"><UiSegmented v-model="draft.mode" size="sm" aria-label="怎么合起来算" :options="COMBINE" /></div>
          <label class="row thr"><span class="small">门槛</span><input v-model="draft.threshold" class="input sm set-num" inputmode="decimal" aria-label="门槛" /><span class="small muted grow">{{ thresholdHint }}</span></label>
        </template>
        <p v-else class="small">{{ COMBINE.find((c) => c.value === draft!.mode)?.label }}，门槛 {{ draft.threshold }}</p>
      </div>

      <div class="context">
        <div class="sub small"><strong>给模型的背景</strong><span class="muted"> · 每块最多几个字，合计 {{ contextTotal }} 字，最多给 {{ view.plan.contextLimit ?? 3000 }} 字</span></div>
        <div class="ctx-grid">
          <label v-for="(_, key) in draft.context" :key="key" class="ctx">
            <span class="small">{{ contextLabel(String(key)) }}</span>
            <input v-if="scope !== 'mine'" v-model="draft.context[key]" class="input sm set-num" inputmode="numeric" :aria-label="`${contextLabel(String(key))}的字数上限`" />
            <span v-else class="small muted">{{ draft.context[key] }} 字</span>
          </label>
        </div>
      </div>

      <div v-if="dirty || replay" class="savebar" role="status">
        <template v-if="dirty">
          <input v-model="draft.reason" class="input sm grow reason" maxlength="200" placeholder="为什么改（必填）" aria-label="为什么改" />
          <div class="row wrap acts">
            <button class="btn ghost sm" type="button" :disabled="!!busy" @click="reset">放弃</button>
            <button class="btn ghost sm" type="button" :disabled="!!busy" @click="preview">{{ busy === "replay" ? "在算…" : "先看影响" }}</button>
            <button class="btn primary sm" type="button" :disabled="!!busy" @click="save">{{ busy === "save" ? "保存中…" : "保存" }}</button>
          </div>
        </template>
        <div v-if="replay" class="impact">
          <p class="small"><strong>{{ replay.preview ? "如果这样改" : "已保存" }}：</strong>{{ replayText(replay) }}</p>
          <p v-if="replay.missedGroups.length" class="small">
            抽查漏看过的：<template v-for="(g, i) in replay.missedGroups" :key="g"><span v-if="i"> · </span><router-link :to="missedLink(g)">第 {{ i + 1 }} 批</router-link></template>
          </p>
        </div>
        <p v-if="saveError" class="small bad" role="alert">{{ saveError }}</p>
      </div>

      <div class="history">
        <div class="sub small"><strong>修改记录</strong><span class="muted"> · {{ scope === "mine" ? "你自己这一层的" : scope === "chat" ? "全局和这个群的" : "全局的" }}最近 20 版</span></div>
        <p v-if="!history.length" class="small muted">{{ scope === "mine" ? "你还没改过自己的。" : layers.length ? "这一层还没改过。" : `还没改过，用的是内置的 ${view.plan.questions.length} 道题。` }}</p>
        <DecisionPlanHistory v-else :history="history" :current="mineLayer?.id" :busy="!!busy" :where="versionWhere" :who="whoName" @revert="revert" />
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
  display: grid;
  grid-template-columns: minmax(0, 220px) auto;
  gap: 8px;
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
@media (max-width: 640px) {
  .add-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
}
</style>

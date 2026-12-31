<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { get, onServerEvent, onServerResync, post } from "../../../api";
import { pageParam } from "../../../lib/route";
import { currentSpace, state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import TopicWatch from "../components/TopicWatch.vue";
import TopicRows from "../components/TopicRows.vue";
import { askFor, available, base, phrase, roots, scopeName, shortTime, type Catalog, type Head, type Past, type Request, type Result } from "../lib/model";

const TopicEditor = defineAsyncComponent(() => import("../components/TopicEditor.vue"));
const ProposalDetail = defineAsyncComponent(() => import("../../improve/components/ProposalDetail.vue"));
const router = useRouter(), routeId = pageParam("topics"), space = state.space;
const url = base(space), filter = ref("");
const catalog = ref<Catalog>(), failure = ref(""), loading = ref(false);
const topic = computed(() => routeId.value ? catalog.value?.topics.find(t => t.id === routeId.value) : catalog.value?.topics[0]);
const selected = computed(() => topic.value?.id);
const matches = computed(() => {
  const s = filter.value.trim().toLowerCase();
  return catalog.value?.topics.filter(t => [t.draft.name, t.draft.question, roots[t.draft.root]].some(v => v.toLowerCase().includes(s))) ?? [];
});
const result = ref<Result>(), reading = ref(false), problem = ref("");
const effective = ref<string | null>(null), known = ref<string | null>(null), timing = ref(false);
const editing = ref<{ head?: Head; pause?: boolean; restore?: Past }>();
const proposal = ref<Request>(), showHistory = ref(false), past = ref<Past[]>(), historyError = ref("");
const canEdit = computed(() => !!catalog.value?.groups.length && state.me?.role !== "observer");
const watcherFields = computed(() => {
  const t = topic.value;
  const group = catalog.value?.groups.find(g => g.scope === t?.scope);
  return group && t ? available(group, t.draft) : [];
});
const activeRows = computed(() => !!topic.value && result.value?.head.revision === topic.value.revision);
const message = (e: unknown) => (e as Error).message;
let generation = 0, seq = 0, request = 0;

async function load() {
  const tag = ++generation;
  loading.value = true;
  try {
    const data = await get<Catalog>(url);
    if (generation !== tag) return;
    catalog.value = data;
    failure.value = "";
  } catch (e) {
    if (generation !== tag) return;
    catalog.value = result.value = undefined;
    editing.value = undefined;
    showHistory.value = false;
    failure.value = message(e);
  } finally { if (generation === tag) loading.value = false; }
}
async function read(more = false) {
  const head = topic.value, old = more ? result.value : undefined;
  const ticket = ++seq;
  problem.value = "";
  if (!old) result.value = undefined;
  if (!head?.enabled) { reading.value = false; return; }
  reading.value = true;
  try {
    const data = await post<Result>(url + "/read", { topic: head.id, base: head.revision,
      cursor: old?.next, effectiveAt: effective.value ?? undefined, knownAt: known.value ?? undefined, limit: 12 });
    if (ticket !== seq) return;
    result.value = old ? { ...data, people: { ...old.people, ...data.people }, rows: [...old.rows, ...data.rows] } : data;
  } catch (e) {
    if (ticket !== seq) return;
    result.value = undefined;
    problem.value = message(e);
  } finally { if (ticket === seq) reading.value = false; }
}
watch(selected, () => {
  effective.value = known.value = null;
  timing.value = showHistory.value = false;
  past.value = undefined;
});
watch([topic, effective, known], () => { void read(); });
async function history() {
  const head = topic.value;
  if (!head) return;
  const token = ++request;
  showHistory.value = true;
  past.value = undefined;
  historyError.value = "";
  try {
    const data = await get<Catalog>(url + "?topic=" + encodeURIComponent(head.id));
    if (token === request && selected.value === head.id) past.value = data.history?.revisions ?? [];
  } catch (e) { if (token === request) historyError.value = message(e); }
}
function edit(head?: Head, pause = false, restore?: Past) {
  showHistory.value = false;
  editing.value = { head, pause, restore };
}
function proposed(p: Request) {
  editing.value = undefined;
  proposal.value = p;
}
async function changed() {
  const p = proposal.value;
  await load();
  if (!p || proposal.value?.id !== p.id) return;
  try {
    const data = await get<{ proposal: { resultRefs: string[] } }>(`/api/proposals/${p.kind}/${p.id}`);
    const next = data.proposal.resultRefs[0]?.match(/^topic:([\w-]+)@/)?.[1];
    if (next && catalog.value?.topics.some(t => t.id === next) && proposal.value?.id === p.id) void router.replace("/topics/" + next);
  } catch { /* The proposal panel shows the authorization or version error. */ }
}
const ask = computed(() => {
  const t = topic.value;
  return askFor(space, t ? `请先查看“${t.draft.name}”专题（${t.id}），${t.draft.model ? "帮我核对这份新凭据和已有记录，先看归属和差异。" : "按当前依据回答这个问题。" }`
    : "帮我把经常查的一组问题整理成专题，先看已有的，再给我看试算。");
});

let timer: number | undefined;
function refreshSoon() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => { void load(); if (showHistory.value) void history(); }, 300);
}
const off = onServerEvent(e => {
  if (e.type === "changed" && (!e.spaceId || e.spaceId === space) && ["space", "item", "page", "source", "topic", "user"].includes(e.entity)) refreshSoon();
});
const resync = onServerResync(refreshSoon);
onBeforeUnmount(() => { ++generation; ++seq; ++request; window.clearTimeout(timer); off(); resync(); });
void load();
</script>

<template>
  <div class="topics" :class="{ chosen: routeId }">
    <aside class="list">
      <header class="heading">
        <h1>专题</h1><span class="spacer" />
        <button v-if="canEdit" class="btn sm icon" type="button" title="新建专题" aria-label="新建专题" @click="edit()"><Icon name="plus" /></button>
      </header>
      <div class="search"><input class="input" v-model="filter" placeholder="按名称或问题筛选" aria-label="筛选专题" /></div>
      <div class="entries">
        <Skeleton v-if="!catalog && loading" :rows="4" />
        <p v-else-if="failure" role="alert" class="error">{{ failure }} <button class="btn sm" @click="load">重试</button></p>
        <div v-else-if="!matches.length" class="none muted">
          {{ filter ? "没有匹配的专题" : "这个空间还没有专题" }}
          <button v-if="filter" class="btn sm" @click="filter = ''">清除筛选</button>
          <button v-else-if="canEdit" class="btn sm" @click="edit()">从模板开始</button>
          <RouterLink v-if="!filter" :to="ask">跟助手说说要查什么</RouterLink>
        </div>
        <VirtualList v-else :items="matches" :item-key="t => t.id" :estimate="105" v-slot="{ item: t }">
          <RouterLink :to="'/topics/' + t.id" class="entry" :class="{ selected: t.id === selected }">
            <strong>{{ t.draft.name }}</strong>
            <span>{{ t.draft.question }}</span>
            <small>{{ scopeName[t.scope] }} · {{ roots[t.draft.root] }}<template v-if="!t.enabled"> · 已停用</template></small>
          </RouterLink>
        </VirtualList>
      </div>
    </aside>
    <main class="view" :key="selected">
      <div class="body">
        <RouterLink class="back" to="/topics"><Icon name="left" :size="14" />全部专题</RouterLink>
        <Skeleton v-if="!catalog && loading" variant="text" :rows="6" />
        <p v-else-if="failure" role="alert" class="error">{{ failure }} <button class="btn sm" @click="load">重试</button></p>
        <div v-else-if="!topic" class="empty">
          <Icon name="notebook" :size="34" />
          <h2>{{ routeId ? "当前空间找不到这个专题" : "把常查的问题留在这里" }}</h2>
          <p class="muted">{{ routeId ? "选择其他专题，或切回原来的空间。" : "可以从一组已有记录开始，例如按版本核对交付和验收。" }}</p>
          <button v-if="canEdit" class="btn primary" @click="edit()">选择模板</button>
        </div>
        <template v-else>
          <header class="page-head">
            <div class="headline"><h1>{{ topic.draft.name }}</h1><p>{{ topic.draft.question }}</p></div>
            <div class="actions">
              <button class="btn sm" @click="history">修订记录</button>
              <button v-if="canEdit && topic.enabled" class="btn sm" @click="edit(topic, true)">停用</button>
              <button v-if="canEdit" class="btn primary sm" @click="edit(topic)">{{ topic.enabled ? "修改" : "核对并恢复" }}</button>
            </div>
          </header>
          <div class="overview">
            <span><Icon :name="topic.scope === 'personal' ? 'lock' : 'layers'" :size="14" />{{ scopeName[topic.scope] }}</span>
            <span>{{ currentSpace()?.name }} · {{ roots[topic.draft.root] }}</span>
            <span class="spacer" />
            <TopicWatch v-if="canEdit && topic.enabled" :key="topic.revision" :head="topic" :space="space"
              :fields="watcherFields" :rows="activeRows && result ? result.rows : []" @proposed="proposed" />
            <RouterLink :to="ask">{{ topic.draft.model ? "请助手核对凭据" : "带着专题提问" }} <Icon name="right" :size="13" /></RouterLink>
          </div>
          <p v-if="!topic.enabled" class="notice">专题已停用，原记录和修订历史仍保留。恢复前会重新核对字段和范围。</p>
          <template v-else>
            <div class="controls">
              <strong>查询结果</strong>
              <span v-if="activeRows && result" class="small muted">{{ result.rows.length }} 条{{ result.next ? "，还有下一页" : "" }} · {{ shortTime(result.at) }}</span>
              <span class="spacer" />
              <button v-if="topic.draft.model" class="btn sm ghost" type="button" @click="timing = !timing">{{ timing ? "收起时间" : "按时间查" }}</button>
              <button class="btn sm icon" type="button" title="重新查询" aria-label="重新查询" :disabled="loading || reading" @click="load"><Icon name="refresh" :size="15" /></button>
            </div>
            <div v-if="timing || known || effective" class="timing">
              <label class="field"><span>何时生效</span><UiDateTime v-model="effective" aria-label="生效时间" placeholder="现在" /></label>
              <label class="field"><span>截至何时已知</span><UiDateTime v-model="known" aria-label="得知时间" placeholder="现在" /></label>
              <button class="btn sm" @click="known = effective = null; timing = false">回到现在</button>
            </div>
            <div v-if="problem" class="notice" role="alert">{{ problem }} <button class="btn sm" @click="load">重新打开</button></div>
            <Skeleton v-else-if="!activeRows || !result" variant="cards" :rows="3" />
            <template v-else>
              <div v-if="topic.draft.where?.length" class="rules small">
                <span v-for="(r, i) of topic.draft.where" :key="i">{{ phrase(r, result.fields) }}</span>
              </div>
              <TopicRows v-if="result.rows.length" :draft="topic.draft" :fields="result.fields" :page="result" />
              <div v-else class="notice">
                {{ result.next ? "这一页没有符合条件的记录，可以继续查。" : "当前范围暂无符合条件的记录。可以检查条件，或让助手核对已有材料。" }}
              </div>
              <p v-if="result.note" class="muted small">{{ result.note }}</p>
              <button v-if="result.next" class="btn more" :disabled="reading" @click="read(true)">继续查</button>
            </template>
          </template>
        </template>
      </div>
    </main>
    <TopicEditor v-if="editing && catalog" v-bind="editing" :groups="catalog.groups" :space="space" @close="editing = undefined" @proposed="proposed" />
    <SideSheet v-if="showHistory && topic" label="专题修订记录" tag="修订记录" @close="showHistory = false">
      <h2>{{ topic.draft.name }}</h2>
      <p v-if="historyError" role="alert" class="error">{{ historyError }}</p>
      <Skeleton v-else-if="!past" :rows="4" />
      <VirtualList v-else :items="past" :item-key="r => r.revision" :estimate="145" v-slot="{ item: r }">
        <div class="past">
          <div class="controls">
            <strong>{{ r.enabled ? "采用" : "停用" }} · {{ r.draft.name }}</strong>
            <span class="spacer" />
            <span v-if="r.revision === topic.revision" class="small muted">当前修订</span>
            <button v-else-if="canEdit && r.enabled" class="btn sm" @click="edit(topic, false, r)">预览恢复</button>
          </div>
          <p>{{ r.draft.question }}</p>
          <span class="muted small">{{ shortTime(r.at) }} · {{ r.draft.columns.length }} 个字段</span>
        </div>
      </VirtualList>
    </SideSheet>
    <ProposalDetail v-if="proposal" :target="proposal" @close="proposal = undefined" @changed="changed" @list="router.push('/evolution')" />
  </div>
</template>

<style scoped>
.topics { height: 100%; min-height: 0; display: grid; grid-template-columns: 300px minmax(0, 1fr); }
.list { background: var(--panel); display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--line); }
.heading, .controls, .actions, .overview, .timing, .rules { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.heading { padding: 22px 16px 12px 20px; }
h1, h2 { margin: 0; font-weight: 650; color: var(--ink); }
h1 { font-size: 22px; }
h2 { font-size: 18px; }
.search { padding: 0 16px 14px; border-bottom: 1px solid var(--line); }
.entries, .view { min-height: 0; overflow-y: auto; }
.entry { display: grid; gap: 4px; text-decoration: none; padding: 16px 19px; color: var(--ink); border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.entry strong { line-height: 1.45; font-size: 14px; font-weight: 600; }
.entry span { font-size: 13px; color: var(--ink-2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.entry small { font-size: 12px; color: var(--muted); margin-top: 3px; }
.entry:hover { background: var(--hover); }
.entry.selected { background: var(--accent-soft); box-shadow: inset 3px 0 var(--accent); }
.entry.selected strong, .back, .overview a { color: var(--accent); }
.none, .empty { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 52px 18px; gap: 14px; }
.empty { padding-top: min(20vh, 140px); color: var(--muted); }
.empty p, .controls { margin: 0; }
.body { max-width: 872px; margin: auto; padding: 29px 32px 64px; overflow-wrap: anywhere; }
.headline { flex: 1 1 310px; }
.page-head { align-items: flex-start; margin-bottom: 15px; }
.overview { padding-bottom: 17px; gap: 4px 14px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--ink-2); }
.overview span, .overview a { display: inline-flex; align-items: center; gap: 5px; }
.controls { margin: 17px 0 12px; }
.controls strong { font-weight: 600; font-size: 15px; }
.rules, .timing { margin-bottom: 14px; }
.rules span { padding: 4px 8px; background: var(--sunken); border-radius: var(--radius-sm); color: var(--ink-2); }
.timing { align-items: flex-end; }
.timing label { flex: 1 1 148px; }
.notice { background: var(--panel); border: 1px solid var(--line); padding: 16px; border-radius: var(--radius); color: var(--ink-2); line-height: 1.6; }
.error { color: var(--danger); margin: 14px; }
.past { padding-bottom: 15px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.past p { margin: 0 0 5px; }
.more { width: 100%; }
.back { display: none; }
@media (max-width: 1060px) { .topics { grid-template-columns: 260px minmax(0, 1fr); } .body { padding: 24px; } }
@media (max-width: 760px) {
  .topics { height: calc(100% - 48px); display: block; }
  .topics.chosen .list, .topics:not(.chosen) .view { display: none; }
  .list, .view { height: 100%; border: 0; }
  .body { padding: 14px 14px 56px; }
  .back { display: inline-flex; align-items: center; gap: 3px; font-size: 13px; margin-bottom: 14px; }
  .heading { padding-top: 16px; }
  .page-head { gap: 10px; }
  .overview .spacer { display: none; }
  .entry.selected { box-shadow: none; background: var(--panel); }
  .entry.selected strong { color: var(--ink); }
  .controls { gap: 6px; }
}
</style>

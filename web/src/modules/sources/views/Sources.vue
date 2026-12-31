<script setup lang="ts">
import CopyReference from "../../../ui/citations/CopyReference.vue";
import WorkProduct from "../components/WorkProduct.vue";
import { featureOn, moduleOn } from "../../../lib/caps";
import RichText from "../../../ui/RichText.vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { pageParam } from "../../../lib/route";
import { get, post, put, type Source } from "../../../api";
import UiSegmented from "../../../ui/UiSegmented.vue";
import RangeChoice from "../../../ui/RangeChoice.vue";
import ChatView, { type PickedMessage } from "../components/ChatView.vue";
import DeleteMenu from "../../erasure/components/DeleteMenu.vue";
import RequestSheet from "../../erasure/components/RequestSheet.vue";
import { pickedScope } from "../../erasure/lib/erasure";
import { scopeQuery } from "../../../../../src/kernel/base/erase-scope";
import CodeView from "../components/CodeView.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import VirtualList from "../../../ui/VirtualList.vue";
import SourceTree from "../components/SourceTree.vue";
import SourceReview from "../components/SourceReview.vue";
import { isPath, readsAsDocument, shouldLoadMore, treeName } from "../lib/sources";
import UiSelect from "../../../ui/UiSelect.vue";
import Icon from "../../../ui/Icon.vue";
import { confirmDialog } from "../../../lib/dialog";
import Markdown from "../../../ui/Markdown.vue";
import SourceAttention from "../components/SourceAttention.vue";
import MeetingCheck from "../components/MeetingCheck.vue";
import SourceReadingTier from "../components/SourceReadingTier.vue";
import { canDigestSpace } from "../lib/digest-access";
import DigestJobs from "../components/DigestJobs.vue";
import SourceStructured from "../components/SourceStructured.vue";
import ChatDigest from "../components/ChatDigest.vue";
import GiveBack from "../components/GiveBack.vue";
import { sourceDisplay } from "../lib/source-display";
import { currentSpace, fmtTime, relTime, state, toast } from "../../../store";
import { type Detail, useSourceView } from "../lib/source-view";

const route = useRoute();
const router = useRouter();
const list = ref<Source[]>([]);
const total = ref(0);
const PAGE = 200;
/** Lines of a source loaded at first; a long chat or document loads the rest on request. */
const WINDOW = 3000;
const loadingMore = ref(false);
const q = ref("");
const kind = ref("");
// How much the owner cares: focus / normal / reference / ignore (sources/attention.ts).
const level = ref("");
/** 贴了这个标签的（处理插件和账号密码的识别贴的），从标签本身或设置页点过来：列成一串，不按目录。 */
const label = computed(() => (typeof route.query.label === "string" ? route.query.label : ""));
const labels = computed(() => { const l = detail.value?.source.meta?.labels; return Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : []; });
const levelCounts = ref<Record<string, number> | null>(null);
const LEVEL_SHORT: Record<string, string> = { focus: "重点", reference: "仅检索", ignore: "忽略" };
const levelOptions = computed(() => [
  { value: "", label: "所有关注程度" },
  ...(["focus", "normal", "reference", "ignore"] as const).map((v) => ({ value: v, label: `${{ focus: "重点", normal: "一般", reference: "仅检索", ignore: "忽略" }[v]}${levelCounts.value?.[v] ? ` ${levelCounts.value[v]}` : ""}` })),
]);
const kindOptions = [
  { value: "", label: "所有类型" },
  ...Object.entries({ doc: "文档", code: "代码", chat: "聊天", note: "笔记", web: "网页", image: "图片", conversation: "对话", work: "工作文件" }).map(([value, label]) => ({ value, label })),
];
const digestOpen = ref(false);
async function loadLevels() {
  try {
    levelCounts.value = (await get<{ counts: Record<string, number> }>(`/api/sources/levels?space=${encodeURIComponent(state.space)}`)).counts;
  } catch {
    levelCounts.value = null;
  }
}
const detail = ref<Detail | null>(null);
const raw = ref(false);
const archive = ref<{ route?: { reason: string } | null; /** 自动归过来之前是谁的，现在这个人能还回去。 */ from?: string | null; history: { from_space: string; to_space: string; reason: string; at: string }[] } | null>(null);
const moveTarget = ref("");
const moveReason = ref("");
const moving = ref(false);
const showMove = ref(false);
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
async function moveOriginal() {
  const s = detail.value?.source;
  if (!s || !moveTarget.value || !moveReason.value.trim()) return toast("选择目标空间并写明依据", "error");
  if (!(await confirmDialog("把这份材料移到其他空间？", { message: "材料 ID 和已有引用不变；之后自动归档不会再改动它。", okText: "移过去" }))) return;
  moving.value = true;
  try {
    const there = await post<Source>(`/api/sources/${s.id}/move`, { space: moveTarget.value, hash: s.hash, reason: moveReason.value });
    await Promise.all([load(), loadDetail()]);
    showMove.value = false;
    toast(there.id === s.id ? "已移到新空间" : `「${spaceName(there.spaceId)}」里放了一份处理过的副本，原文还在这里`, "ok", there.id === s.id ? undefined : `#/sources/${there.id}`);
  } catch (e) { toast((e as Error).message, "error"); }
  finally { moving.value = false; }
}
const collapsed = ref(new Set<string>());
/** Folders start collapsed; once the user expands one, keep it expanded across loads. */
const expandedOnce = ref(new Set<string>());
const listLoading = ref(true);
const detailLoading = ref(false);
const space = computed(() => currentSpace());
const id = pageParam("sources");
const hl = computed(() => (route.query.from ? { from: Number(route.query.from), to: Number(route.query.to ?? route.query.from) } : null));

let loadSeq = 0;
const itemsEl = ref<HTMLElement | null>(null);
/** A business space's repositories (each its own space underneath), and a repository's business space. */
const repos = computed(() => state.spaces.filter((s) => s.parentId === state.space));
const parentSpace = computed(() => state.spaces.find((s) => s.id === space.value?.parentId) ?? null);
/** Spaces other than repositories are browsed as the catalog tree (SourceTree loads it lazily). */
const catalogView = computed(() => !!space.value && space.value.kind !== "repo" && !label.value);
const digestAllowed = computed(() => catalogView.value && canDigestSpace(state.space));
watch([() => state.me?.id, () => state.space, digestAllowed], () => { digestOpen.value = false; }, { flush: "sync" });
/** Only the flat list (no space chosen) pages through /api/sources; the tree and a repository do not. */
const paged = computed(() => !catalogView.value && space.value?.kind !== "repo");
const qApplied = ref("");
const treeRef = ref<InstanceType<typeof SourceTree> | null>(null);
const reviewRef = ref<InstanceType<typeof SourceReview> | null>(null);
/** The review list (agents' notes and folder levels waiting for the owner) instead of the tree. */
const reviewing = ref(route.query.review === "1");
watch(() => route.query.review, (v) => { reviewing.value = v === "1"; });
const reviewCount = ref(0);
async function loadReviewCount() {
  try {
    const r = await get<{ notes: unknown[]; levels: unknown[] }>(`/api/sources/review?space=${encodeURIComponent(state.space)}`);
    reviewCount.value = r.notes.length + r.levels.length;
  } catch {
    reviewCount.value = 0;
  }
}
async function load() {
  const seq = ++loadSeq;
  qApplied.value = q.value;
  exhausted.value = false;
  if (catalogView.value) {
    list.value = [];
    listLoading.value = false;
    return;
  }
  listLoading.value = true;
  try {
    // A repository is shown as a tree: it needs every path at once (a page of a collapsed tree
    // has wrong folder counts and nothing to scroll). The path list is light, no line counts.
    if (space.value?.kind === "repo") {
      const p = new URLSearchParams({ space: state.space });
      if (q.value) p.set("q", q.value);
      if (kind.value) p.set("kind", kind.value);
      const paths = await get<Source[]>(`/api/sources/paths?${p}`);
      if (seq !== loadSeq) return;
      list.value = paths;
      total.value = paths.length;
      return;
    }
    const r = await loadPage(0);
    if (seq !== loadSeq) return;
    list.value = r.sources;
    total.value = r.total;
  } finally {
    if (seq === loadSeq) listLoading.value = false;
  }
  void fillScreen();
}
/** Keep loading while the list does not fill its column: there is nothing to scroll yet. */
async function fillScreen() {
  await nextTick();
  const el = itemsEl.value;
  if (el && wantsMore(el.scrollHeight - el.clientHeight - el.scrollTop) && (await loadMore())) void fillScreen();
}
async function loadPage(offset: number) {
  const p = new URLSearchParams({ space: state.space, limit: String(PAGE), offset: String(offset) });
  if (q.value) p.set("q", q.value);
  if (kind.value) p.set("kind", kind.value);
  if (level.value) p.set("level", level.value);
  if (label.value) p.set("label", label.value);
  return get<{ total: number; sources: Source[] }>(`/api/sources?${p}`);
}
/** A page came back empty: stop even if the total says there is more. Reset by `load`. */
const exhausted = ref(false);
function wantsMore(distance = 0) {
  return shouldLoadMore({ paged: paged.value, loading: loadingMore.value, loaded: list.value.length, total: total.value, exhausted: exhausted.value, distance });
}
/** The next page of the flat list; false when nothing was loaded. */
async function loadMore() {
  if (!wantsMore()) return false;
  const seq = loadSeq;
  loadingMore.value = true;
  try {
    const r = await loadPage(list.value.length);
    if (seq !== loadSeq) return false;
    if (!r.sources.length) exhausted.value = true;
    list.value.push(...r.sources);
    total.value = r.total;
    return r.sources.length > 0;
  } finally {
    loadingMore.value = false;
  }
}
function onListScroll(ev: Event) {
  const el = ev.target as HTMLElement;
  if (wantsMore(el.scrollHeight - el.scrollTop - el.clientHeight)) void loadMore();
}
/** The owner asked for the whole text of this source. */
const wantAll = ref(false);
let detailSeq = 0;
async function loadDetail(full = wantAll.value) {
  const seq = ++detailSeq;
  if (!id.value) return void (detail.value = null);
  detailLoading.value = true;
  try {
    // A chat opens at its latest messages, anything else at the top; a cited range is always included.
    const h = hl.value;
    const range = full ? "from=1&to=100000000" : h ? `from=${Math.max(1, h.from - WINDOW / 2)}&to=${h.to + WINDOW / 2}` : `window=${WINDOW}`;
    const d = await get<Detail>(`/api/sources/${id.value}?${range}`);
    if (seq !== detailSeq || d.source.id !== id.value) return;
    // A table or records cover the whole text: their rows are line ranges of all of it.
    if (!full && sourceDisplay(d.source.meta) && (d.lineStart > 1 || d.lineEnd < d.source.lines)) {
      wantAll.value = true;
      return void (await loadDetail(true));
    }
    if (detail.value?.source.id !== d.source.id) structured.value = "struct";
    detail.value = d;
    moveTarget.value = d.source.spaceId;
    // Read as one of their groups filed in a space they cannot open: the text only, no filing history.
    const history = d.asReader ? null : await get<typeof archive.value>(`/api/sources/${d.source.id}/archive`);
    if (seq !== detailSeq || d.source.id !== id.value) return;
    archive.value = history;
    moveReason.value = "";
    // Chats open as a chat even from a citation; the highlighted message is scrolled to.
    // A document reads laid out with the cited part set off (docParts), like the citation drawer.
    raw.value = d.source.kind === "code" || (!!hl.value && d.source.kind !== "chat" && !readsAsDocument(d.source));
  } finally {
    if (seq === detailSeq) detailLoading.value = false;
  }
}
let qTimer: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  void load();
  void loadDetail();
  void loadLevels();
  if (catalogView.value) void loadReviewCount();
});
watch(kind, load);
watch([level, label], load);
/** After a level or a note changed: the detail, the counts and the list's badges. */
// Who may see a source beyond its space (src/kernel/identity/visibility.ts): the owner and the space's managers decide.
const managesSpace = (space: string) => !state.me || state.me.role === "owner" || !!state.me.manages?.includes(space);
/** “按飞书权限” is a Feishu document's own property (apart from its space's setting): offered for those only. */
const visibilityOptions = (s: Source) => [
  { value: "space", label: "空间成员" },
  ...(moduleOn("lark") && s.kind === "doc" && s.meta?.documentId ? [{ value: "lark-access", label: "按飞书权限" }] : []),
  { value: "restricted", label: "受限" },
];
async function setVisibility(v: string) {
  const s = detail.value?.source;
  if (!s) return;
  try {
    const r = await put<{ visibility: "space" | "restricted" | "lark-access" }>(`/api/sources/${s.id}/visibility`, { visibility: v });
    (s as Source & { visibility?: string }).visibility = r.visibility;
    toast(r.visibility === "restricted" ? "已设为受限：只有你和这个空间的管理者能看" : r.visibility === "lark-access" ? "只有飞书里能看这篇的人读得到全文" : "空间成员都能看", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function attentionChanged() {
  await Promise.all([loadDetail(), loadLevels(), treeRef.value?.reload(), reviewing.value ? reviewRef.value?.load() : loadReviewCount()]);
  const s = detail.value?.source;
  const row = s && list.value.find((x) => x.id === s.id);
  if (row && s) Object.assign(row, { attention: s.attention, attentionBy: s.attentionBy });
}
watch(q, () => {
  clearTimeout(qTimer);
  qTimer = setTimeout(load, 200);
});
watch(id, () => {
  wantAll.value = false;
  void loadDetail();
});
function loadAll() {
  wantAll.value = true;
  void loadDetail();
}
// Jumping to lines outside what is loaded (the outline, a citation) loads around them.
watch(hl, (h) => {
  const d = detail.value;
  if (h && d && d.source.id === id.value && (h.from < d.lineStart || h.to > d.lineEnd)) void loadDetail();
});

/** Directory tree for repo-like spaces; flat list otherwise. */
const tree = computed(() => {
  type Node = { name: string; path: string; dirs: Map<string, Node>; files: Source[] };
  const root: Node = { name: "", path: "", dirs: new Map(), files: [] };
  for (const s of list.value) {
    // URLs and conversation identifiers are individual sources, not file paths.
    if (!isPath(s.uri)) {
      root.files.push(s);
      continue;
    }
    const parts = s.uri.replace(/\\/g, "/").split("/").filter(Boolean);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] });
      node = node.dirs.get(part)!;
    }
    node.files.push(s);
  }
  type Row =
    | { kind: "dir"; depth: number; dir: string; path: string; count: number }
    | { kind: "file"; depth: number; source: Source };
  const rows: Row[] = [];
  const count = (n: Node): number => n.files.length + [...n.dirs.values()].reduce((a, d) => a + count(d), 0);
  const expanded = (path: string) => q.value ? true : expandedOnce.value.has(path);
  const walk = (n: Node, depth: number) => {
    for (const d of [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      rows.push({ kind: "dir", depth, dir: d.name, path: d.path, count: count(d) });
      if (expanded(d.path)) walk(d, depth + 1);
    }
    for (const f of n.files.sort((a, b) => treeName(a).localeCompare(treeName(b), "zh"))) rows.push({ kind: "file", depth, source: f });
  };
  walk(root, 0);
  return rows;
});
const isTree = computed(() => space.value?.kind === "repo" && list.value.length > 12 && list.value.some((s) => /[\\/]/.test(s.uri) && (!/^[a-z][a-z\d+.-]*:/i.test(s.uri) || /^[a-z]:[\\/]/i.test(s.uri))));
function toggle(path: string) {
  const next = new Set(expandedOnce.value);
  next.has(path) ? next.delete(path) : next.add(path);
  expandedOnce.value = next;
}
function expandedInView(path: string) {
  return q.value || expandedOnce.value.has(path) ? "down" : "right";
}
const {
  isChat, digestChat, digestGroup, larkChatId, backfill, makeCards, isMarkdown, display, structured, showStructured,
  viewOptions, parserId, parserLine, pickLines, rawAt, docParts, citedEl, outlineJump, jumpedByOutline, outline,
} = useSourceView(detail, raw, hl, route, router);
type Relations = {
  callers: { sourceId: string; uri: string; fromQname: string; line: number }[];
  callees: { sourceId: string | null; uri: string | null; qname: string | null; name: string; line: number }[];
};
const symbol = ref<string | null>(null);
const relations = ref<Relations | null>(null);
async function goLine(line: number, end: number, qname?: string) {
  // A laid-out document or a chat stays as it is read; code and plain text are already line views.
  if (!isMarkdown.value && !isChat.value) raw.value = true;
  outlineJump.value = `${line}-${end}`;
  router.replace({ query: { from: String(line), to: String(end) } });
  if (!qname || !detail.value || detail.value.source.kind !== "code") return;
  symbol.value = qname;
  relations.value = await get<Relations>(`/api/sources/${detail.value.source.id}/relations?qname=${encodeURIComponent(qname)}`);
}
watch(id, () => {
  symbol.value = null;
  relations.value = null;
});
const resolvedCallees = computed(() => relations.value?.callees.filter((c) => c.qname) ?? []);
const otherCallees = computed(() => [...new Set(relations.value?.callees.filter((c) => !c.qname).map((c) => c.name) ?? [])]);
async function openSymbol(sourceId: string, qname: string) {
  const o = await get<{ outline: Detail["outline"] }>(`/api/sources/${sourceId}?from=1&to=1`);
  const s = o.outline.symbols.find((x) => x.qname === qname);
  await router.push({ path: `/sources/${sourceId}`, query: s ? { from: String(s.line_start), to: String(s.line_end) } : {} });
  symbol.value = qname;
  relations.value = await get<Relations>(`/api/sources/${sourceId}/relations?qname=${encodeURIComponent(qname)}`);
}
function removed() {
  router.push("/sources");
  void load();
}
// Deleting: some messages of a chat are ticked in it first; the rest goes from the menu (modules/erasure/components/DeleteMenu.vue).
const picking = ref(false), asking = ref<[number, number] | null>(null);
watch(id, () => { picking.value = false; asking.value = null; });
function pickedMessages(list: PickedMessage[]) {
  const s = detail.value!.source;
  if (detail.value!.erase === "apply") asking.value = [Math.min(...list.map((m) => m.line)), Math.max(...list.map((m) => m.line))];
  else void router.push({ path: "/erase", query: scopeQuery(pickedScope(s.id, list)) });
}
async function sync() {
  await post(`/api/spaces/${state.space}/sync`);
  toast("开始同步目录", "ok");
}
const kindIcon: Record<string, string> = { code: "code", doc: "file", chat: "chat", note: "edit", web: "link", image: "eye", conversation: "chat", work: "layers" };
</script>
<template>
  <div class="sources" :class="{ picked: !!id }">
    <aside class="list-col">
      <div class="head">
        <div class="title-row">
          <strong class="title">材料</strong>
          <span class="muted small count" :title="catalogView && repos.length ? '含下面各仓库的材料' : undefined">{{ listLoading && !list.length ? "" : total }}</span>
          <span class="spacer" />
          <!-- Secondary actions are icons in the narrow column; their words come back when the column is the whole width (≤760px). -->
          <button v-if="digestAllowed" class="btn ghost sm tool" title="分级、整理已入库的材料" aria-label="整理" @click="digestOpen = true"><Icon name="layers" :size="15" /><span class="lbl">整理</span></button>
          <router-link v-if="moduleOn('lark')" to="/sources/kb" class="btn ghost sm tool" title="你能看到的飞书知识库：归入空间，每晚读一些" aria-label="知识库"><Icon name="book" :size="15" /><span class="lbl">知识库</span></router-link>
          <button v-if="space?.rootPath" class="btn ghost sm icon" title="同步关联目录" aria-label="同步关联目录" @click="sync"><Icon name="refresh" :size="15" /></button>
          <button class="btn ghost sm icon" title="保存材料" aria-label="保存材料" @click="state.capture = true"><Icon name="plus" :size="15" /></button>
        </div>
        <!-- The way back from a repository to its business space (docs/v2/loops/coding/coding-work.md 第 4 节); a business space lists its repositories in the tree. -->
        <button v-if="space?.kind === 'repo' && parentSpace" type="button" class="back small" :title="`回到${parentSpace.name}的材料目录`" @click="state.space = parentSpace.id">
          <Icon name="left" :size="13" /><span class="muted">属于</span><span class="ellipsis">{{ parentSpace.name }}</span>
        </button>
        <!-- What the sources are: the words and the type. -->
        <div class="filter-row">
          <input v-model="q" class="input sm grow" placeholder="按标题或路径筛选" aria-label="按标题或路径筛选" />
          <UiSelect v-model="kind" size="sm" width="96px" aria-label="材料类型" :options="kindOptions" />
        </div>
        <!-- How much the owner cares, and the review queue: one is a filter, the other a list of work. -->
        <div v-if="space?.kind !== 'repo'" class="filter-row">
          <UiSelect v-model="level" size="sm" width="132px" aria-label="关注程度" :options="levelOptions" :disabled="reviewing" />
          <span class="spacer" />
          <button v-if="catalogView" type="button" class="btn sm review" :class="reviewing ? 'primary' : 'ghost'" :aria-pressed="reviewing" title="Agent 写的标注和目录定级，按影响排序，确认或否定" @click="reviewing = !reviewing">
            <Icon :name="reviewing ? 'left' : 'check'" :size="14" />{{ reviewing ? "回到目录" : "待复核" }}<span v-if="!reviewing && reviewCount" class="badge accent n">{{ reviewCount }}</span>
          </button>
        </div>
        <div v-if="label" class="filter-row small"><span class="muted">贴了</span><span class="badge accent ellipsis">{{ label }}</span><span class="spacer" /><router-link class="btn ghost sm" :to="{ path: route.path }">看全部</router-link></div>
      </div>
      <div ref="itemsEl" class="items" @scroll.passive="onListScroll">
        <SourceReview v-if="catalogView && reviewing" ref="reviewRef" :space="state.space" @count="(n) => (reviewCount = n)" @changed="attentionChanged" />
        <SourceTree v-else-if="catalogView" ref="treeRef" :space="state.space" :repos="repos" :kind="kind" :level="level" :q="qApplied" :current="id" @total="(n) => (total = n)" @open-space="(s) => (state.space = s)" />
        <Skeleton v-else-if="listLoading && !list.length" :rows="8" />
        <VirtualList v-else-if="isTree" :items="tree" :item-key="(r) => (r.kind === 'dir' ? `d:${r.path}` : r.source.id)" :estimate="28">
          <template #default="{ item: r }">
            <button v-if="r.kind === 'dir'" class="row-btn dir" :style="{ paddingLeft: 8 + r.depth * 14 + 'px' }" @click="toggle(r.path)">
              <Icon :name="expandedInView(r.path)" :size="13" /><Icon name="folder" :size="14" /><span class="ellipsis">{{ r.dir }}</span><span class="muted small">{{ r.count }}</span>
            </button>
            <router-link v-else :to="`/sources/${r.source.id}`" class="row-btn" :class="{ on: r.source.id === id }" :style="{ paddingLeft: 26 + r.depth * 14 + 'px' }">
              <span class="ellipsis" :title="r.source.title">{{ treeName(r.source) }}</span>
            </router-link>
          </template>
        </VirtualList>
        <VirtualList v-else :items="list" :item-key="(s) => s.id" :estimate="52">
          <template #default="{ item: s }">
            <router-link :to="{ path: `/sources/${s.id}`, query: label ? { label } : {} }" class="row-btn flat" :class="{ on: s.id === id }">
              <Icon :name="kindIcon[s.kind] ?? 'file'" :size="15" />
              <div class="grow"><div class="ellipsis">{{ s.title }}</div><div class="muted small">{{ relTime(s.updatedAt) }}<template v-if="s.lines !== undefined"> · {{ s.lines }} 行</template><template v-if="s.attention"> · <span :class="['lvl', s.attention]">{{ LEVEL_SHORT[s.attention] }}</span></template></div></div>
            </router-link>
          </template>
        </VirtualList>
        <div v-if="!catalogView && !list.length && !listLoading" class="empty small">
          <p>{{ label ? "这个空间里没有贴了这个标签的。" : "这个空间还没有材料。" }}</p>
          <button class="btn sm" @click="state.capture = true"><Icon name="plus" :size="14" />保存材料</button>
        </div>
        <!-- Same height whether it is loading or waiting: a row that comes and goes moves the scroll position. -->
        <div v-else-if="paged && list.length < total && !exhausted" class="list-foot muted small">{{ loadingMore ? "加载中…" : "" }}</div>
      </div>
    </aside>
    <main class="detail">
      <div v-if="detailLoading && (!detail || detail.source.id !== id)" class="loading-detail"><Skeleton variant="text" :rows="10" /></div>
      <div v-else-if="!detail" class="empty">
        <Icon name="file" :size="34" />
        <h3>选择一份材料</h3>
        <p>材料是知识库的依据：文档、代码、聊天记录、笔记和网页。Wiki、记忆和回答都引用它们。</p>
      </div>
      <template v-else>
        <header class="dh">
          <div class="muted small mono ellipsis">{{ detail.source.spaceId }} / {{ detail.source.uri }}</div>
          <h1>{{ detail.source.kind === "code" ? detail.source.title.split("/").pop() : detail.source.title }}</h1>
          <div class="row wrap meta">
            <span class="badge">{{ detail.source.kind }}</span>
            <span class="muted small">{{ detail.source.lines }} 行 · 更新于 {{ fmtTime(detail.source.updatedAt) }} · 首次保存 {{ fmtTime(detail.source.capturedAt, false) }}</span>
            <span v-if="detail.source.kind === 'work'" class="muted small">{{ detail.source.meta?.expiresAt ? `${fmtTime(String(detail.source.meta.expiresAt))} 过期` : "永久保留" }}</span>
            <router-link v-for="l in labels" :key="l" class="badge" :to="{ path: route.path, query: { label: l } }" :title="`看这个空间里别的“${l}”`">{{ l }}</router-link>
            <span v-if="parserLine" class="muted small" :title="parserId ?? undefined">{{ parserLine }}</span>
            <span class="spacer" />
            <CopyReference v-if="!detail.source.deletedAt && !(showStructured && hl)" :href="detail.href" :span="hl" :lines="detail.source.lines" />
            <UiSegmented v-if="display" v-model="structured" size="sm" aria-label="怎么看这份材料" :options="viewOptions" />
            <button v-if="(isMarkdown || isChat) && !showStructured" class="btn ghost sm" @click="raw = !raw">{{ raw ? (isChat ? "聊天视图" : "排版视图") : "原文行号" }}</button>
            <button v-if="larkChatId" class="btn ghost sm" title="把更早的消息也读进来" @click="backfill"><Icon name="history" :size="14" />回溯历史</button>
            <button v-if="moduleOn('learn')" class="btn ghost sm" @click="makeCards"><Icon name="cap" :size="14" />生成卡片</button>
            <DeleteMenu v-if="!detail.source.deletedAt" :key="detail.source.id" :source="detail.source" :right="detail.erase" :cited-by="detail.citedBy" :can-pick="isChat && !raw && !showStructured" @pick="picking = true" @removed="removed" />
          </div>
          <MeetingCheck v-if="!detail.source.deletedAt && detail.source.kind === 'meeting' && !detail.asReader" :source-id="detail.source.id" />
          <SourceAttention v-if="!detail.source.deletedAt && !['code','conversation','activity','work'].includes(detail.source.kind)" :source="detail.source" :notes="detail.notes ?? []" @changed="attentionChanged" @go-line="(a, b) => goLine(a, b)" />
          <SourceReadingTier v-if="!detail.source.deletedAt && (detail.readingTier || detail.lastIngest)" :source="detail.source" :reading="detail.readingTier" :last="detail.lastIngest" @changed="loadDetail()" />
          <RangeChoice v-if="!detail.source.deletedAt" class="visibility" kind="source" :id="detail.source.id" :space-id="detail.source.spaceId" :visibility="detail.source.visibility" @changed="loadDetail()" />
          <div v-if="!detail.source.deletedAt && managesSpace(detail.source.spaceId) && detail.source.spaceId.split('-')[0] !== 'personal'" class="row wrap small visibility">
            <span class="muted">谁能看</span>
            <UiSegmented :model-value="(detail.source as Source & { visibility?: string }).visibility ?? 'space'" size="sm" aria-label="谁能看" :options="visibilityOptions(detail.source)" @change="setVisibility" />
            <span class="muted">{{ (detail.source as Source & { visibility?: string }).visibility === 'lark-access' ? "按飞书权限：飞书里能看这篇的人才读得到全文，其他人只看到标题；不会分享出去。" : "受限的材料只有记下的人和空间管理者能看，不会分享出去，共享空间的页面也不能引用它。" }}</span>
          </div>
          <div v-if="featureOn('wiki', 'pages') && detail.citedBy.length" class="cited small">
            被引用：<router-link v-for="p in detail.citedBy" :key="p.page_id" :to="`/wiki/${p.page_id.split('/')[0]}/${p.page_id.split('/').slice(1).join('/')}`" class="badge accent">{{ p.title }}</router-link>
          </div>
          <div v-if="!detail.source.deletedAt && !['code','conversation','activity'].includes(detail.source.kind)" class="archive-info small">
            <div class="row wrap">
              <span class="muted">空间：{{ spaceName(detail.source.spaceId) }}<template v-if="archive?.route?.reason"> · <RichText :text="archive.route.reason" /></template><template v-if="archive?.from"> · 从{{ archive.from }}的个人空间自动归过来的</template></span>
              <button class="btn ghost sm" type="button" :aria-expanded="showMove" @click="showMove = !showMove">{{ showMove ? "收起" : "换空间" }}</button><GiveBack v-if="archive?.from" :id="detail.source.id" :title="detail.source.title" :person="archive.from" @done="removed" />
            </div>
            <div v-if="showMove" class="row wrap move">
              <UiSelect v-model="moveTarget" size="sm" width="160px" :options="state.spaces.map(s => ({ value: s.id, label: s.name }))" aria-label="移到哪个空间" />
              <input v-model="moveReason" class="input sm grow" placeholder="为什么放这里（记入归档记录）" aria-label="归属依据" />
              <button class="btn sm primary" :disabled="moving || !moveReason.trim() || moveTarget === detail.source.spaceId" @click="moveOriginal">移过去</button>
            </div>
            <p v-for="(h, i) in archive?.history" :key="i" class="muted">{{ fmtTime(h.at) }} · {{ spaceName(h.from_space) }} → {{ spaceName(h.to_space) }} · <RichText :text="h.reason" /></p>
          </div>
        </header>
        <ChatDigest v-if="digestChat" :key="digestChat" :chat-id="digestChat" :group="digestGroup" />
        <div v-if="detail.source.deletedAt" class="card pad muted">这份材料已于 {{ fmtTime(detail.source.deletedAt) }} 移除，只保留了身份记录。</div>
        <div v-else class="body">
          <div class="text">
            <WorkProduct v-if="detail.product && (detail.product.result || detail.product.firstRun || detail.product.lastRun || detail.product.expired)"
              :key="detail.source.id" :product="detail.product" />
            <div v-if="detail.lineStart > 1 || detail.lineEnd < (detail.source.lines ?? 0)" class="partial muted small">
              显示第 {{ detail.lineStart }}–{{ detail.lineEnd }} 行，共 {{ detail.source.lines }} 行
              <button class="btn ghost sm" :disabled="detailLoading" @click="loadAll">加载全部</button>
            </div>
            <SourceStructured v-if="showStructured && display" :href="detail.href" :source-id="detail.source.id" :text="detail.text" :start="detail.lineStart" :display="display" :space="detail.source.spaceId" :from="hl?.from" :to="hl?.to" @pick="pickLines" @raw="rawAt" />
            <ChatView v-else-if="isChat && !raw" :source-id="detail.source.id" :text="detail.text" :start="detail.lineStart" :space="detail.source.spaceId" :from="hl?.from" :to="hl?.to" :picking="picking" :pick-text="detail.erase === 'apply' ? '申请删除' : '看会影响什么'" @picked="pickedMessages" @cancel="picking = false" />
            <CodeView v-else-if="raw || !isMarkdown" :text="detail.text" :start="detail.lineStart" :path="detail.source.uri" :from="hl?.from" :to="hl?.to" :wrap="isMarkdown || isChat" />
            <div v-else-if="docParts?.cited.trim()" class="card pad doc">
              <Markdown v-if="docParts.before.trim()" :source="docParts.before" :space="detail.source.spaceId" />
              <div ref="citedEl" :class="jumpedByOutline ? 'jumped' : 'cited-lines'"><Markdown :source="docParts.cited" :space="detail.source.spaceId" /></div>
              <Markdown v-if="docParts.after.trim()" :source="docParts.after" :space="detail.source.spaceId" />
            </div>
            <div v-else class="card pad doc"><Markdown :source="detail.text" :space="detail.source.spaceId" /></div>
          </div>
          <aside v-if="outline.length" class="outline">
            <div class="section-title">结构</div>
            <a v-for="(o, i) in outline" :key="i" href="#" class="ol" :class="{ on: symbol && (o as any).qname === symbol }" :style="{ paddingLeft: ((o as any).depth ?? 1) * 8 - 8 + 'px' }" @click.prevent="goLine(o.line, o.end, (o as any).qname)">
              <span v-if="o.kind" class="k">{{ o.kind.slice(0, 2) }}</span><span class="ellipsis">{{ o.label }}</span>
            </a>
            <div v-if="relations && symbol" class="rel">
              <div class="section-title">{{ symbol }} 被调用 · {{ relations.callers.length }}</div>
              <a v-for="(c, i) in relations.callers" :key="'c' + i" href="#" class="ol" :title="`${c.uri}:${c.line}`" @click.prevent="openSymbol(c.sourceId, c.fromQname)">
                <span class="ellipsis">{{ c.fromQname || "(顶层)" }}</span><span class="muted small ellipsis file">{{ c.uri.split("/").pop() }}</span>
              </a>
              <p v-if="!relations.callers.length" class="muted small">没有解析到调用方（可能是入口、动态调用或外部使用）。</p>
              <div class="section-title">调用 · {{ resolvedCallees.length }}</div>
              <a v-for="(c, i) in resolvedCallees" :key="'e' + i" href="#" class="ol" :title="`${c.uri}`" @click.prevent="openSymbol(c.sourceId!, c.qname!)">
                <span class="ellipsis">{{ c.qname }}</span><span class="muted small ellipsis file">{{ c.uri?.split("/").pop() }}</span>
              </a>
              <p v-if="otherCallees.length" class="muted small ext">外部/未解析：{{ otherCallees.slice(0, 30).join("、") }}</p>
            </div>
          </aside>
        </div>
      </template>
    </main>
    <RequestSheet v-if="asking && detail" :source="detail.source.id" :title="detail.source.title" chat :lines="asking" @close="asking = null" />
    <DigestJobs v-if="digestOpen && digestAllowed" :space="state.space" @close="digestOpen = false; loadLevels()" />
  </div>
</template>

<style scoped>
.partial {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.lvl.focus {
  color: var(--accent);
}
.lvl.ignore {
  text-decoration: line-through;
}
.archive-info { margin-top: 10px; overflow-wrap: anywhere; display: grid; gap: 6px; }
.archive-info p { margin: 0; }
.archive-info .move { gap: 8px; }
.archive-info .grow { flex: 1; min-width: 160px; }
.loading-detail {
  max-width: 760px;
  padding-top: 8px;
}
.rel {
  min-width: 0;
  margin-top: 14px;
  border-top: 1px solid var(--line);
  padding-top: 6px;
}
.rel .ol > .ellipsis:first-child {
  flex: 1 1 auto;
  min-width: 0;
}
.rel .file {
  margin-left: auto;
  flex: none;
  max-width: 45%;
}
.rel .ext {
  word-break: break-all;
  margin: 4px 0 0;
}
.ol.on {
  color: var(--accent);
}
.sources {
  display: flex;
  height: 100%;
}
.list-col {
  width: 300px;
  flex: none;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.head {
  padding: 14px 12px 10px;
  display: grid;
  gap: 8px;
  border-bottom: 1px solid var(--line);
}
.title-row,
.filter-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.title-row {
  gap: 2px;
}
.title-row .title {
  white-space: nowrap;
  margin-right: 4px;
}
.title-row .count {
  white-space: nowrap;
}
.filter-row .grow {
  flex: 1 1 auto;
  min-width: 0;
}
.filter-row :deep(.ui-select) {
  flex: none;
}
.tool {
  padding-inline: 6px;
}
.tool .lbl {
  display: none;
}
.review {
  flex: none;
  gap: 4px;
}
.review .n {
  margin-left: 2px;
}
.back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  justify-self: start;
  border: 0;
  background: none;
  padding: 0;
  color: var(--ink-2);
  cursor: pointer;
}
.back:hover {
  color: var(--accent);
}
.list-foot {
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.items {
  overflow-y: auto;
  padding: 6px;
  flex: 1;
}
.row-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: 0;
  background: none;
  text-align: left;
  padding: 4px 8px;
  border-radius: 6px;
  color: var(--ink-2);
  font-size: 13px;
  cursor: pointer;
  min-width: 0;
}
.row-btn:hover {
  background: var(--hover);
  text-decoration: none;
}
.row-btn.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.row-btn.flat {
  padding: 8px 10px;
  align-items: flex-start;
}
.dir {
  color: var(--ink);
  font-weight: 500;
}
.dir .muted {
  margin-left: auto;
}
.grow {
  flex: 1;
  min-width: 0;
}
.detail {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 22px 28px 60px;
}
.dh {
  margin-bottom: 16px;
  display: grid;
  gap: 6px;
}
.dh h1 {
  font-size: 22px;
}
.meta {
  gap: 6px;
}
.cited {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.body {
  display: flex;
  gap: 20px;
  align-items: flex-start;
}
.text {
  flex: 1;
  min-width: 0;
}
.doc {
  max-width: 820px;
}
.jumped {
  scroll-margin-top: 12px;
}
.outline {
  width: 220px;
  flex: none;
  position: sticky;
  top: 0;
  max-height: calc(100vh - 40px);
  overflow-y: auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 1px;
}
.ol {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  color: var(--ink-2);
  padding: 2px 0;
  font-family: var(--mono);
  min-width: 0;
}
.k {
  font-size: 10px;
  color: var(--muted);
  width: 16px;
  flex: none;
}
@media (max-width: 1100px) {
  .outline {
    display: none;
  }
}
/* Under the app's own bar at the top (App.vue .topbar): the bottom of a chat being picked from stays on the screen. */
@media (max-width: 860px) {
  .sources { height: calc(100% - 47px); }
}
@media (max-width: 760px) {
  .sources {
    flex-direction: column;
  }
  .list-col {
    width: 100%;
    max-height: 40vh;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
  /* Nothing chosen yet: the list is the page (the empty detail only says “选择一份材料”). */
  .sources:not(.picked) .list-col {
    max-height: none;
    flex: 1;
  }
  .sources:not(.picked) .detail {
    display: none;
  }
  .tool .lbl {
    display: inline;
  }
  .detail {
    padding: 16px;
  }
}
</style>

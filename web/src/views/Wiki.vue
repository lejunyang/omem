<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { del, get, onServerEvent, post, put, type Run } from "../api";
import Icon from "../components/Icon.vue";
import Skeleton from "../components/Skeleton.vue";
import UiSelect from "../components/UiSelect.vue";
import WikiAttention, { type StalePage, type Upkeep } from "../components/WikiAttention.vue";
import WikiTree from "../components/WikiTree.vue";
import WikiChecks, { type CheckRecord } from "../components/WikiChecks.vue";
import WikiQuestions, { type WikiQuestion } from "../components/WikiQuestions.vue";
import WikiCoverage from "../components/WikiCoverage.vue";
import { confirmDialog, promptDialog } from "../lib/dialog";
import type { NavNode } from "../lib/wikiTree";
import Markdown from "../components/Markdown.vue";
import PersonProfile from "../components/PersonProfile.vue";
import AsksEditor from "../components/AsksEditor.vue";
import { ASK_LIMIT, savePageAsks } from "../lib/asks";
import { fmtTime, openCitation, relTime, state, toast } from "../store";

type PageSummary = { slug: string; title: string; summary: string; kind: string; updatedAt: string; staleSources: number };
type PageData = {
  id: string;
  spaceId: string;
  slug: string;
  meta: { title: string; summary?: string; kind?: string; updated?: string; asks?: string[] };
  body: string;
  updatedAt: string;
  context: {
    backlinks: { spaceId: string; slug: string; title: string }[];
    sources: { sourceId: string; uri: string; title: string; lineStart: number | null; lineEnd: number | null; stale: boolean; grew?: boolean; deleted: boolean }[];
    missingLinks: string[];
    history: { hash: string; at: string; message: string }[];
  };
  checks?: CheckRecord[];
  audit?: { at: string; verdict: string };
  /** Only for those who may write the Wiki. */
  questions?: WikiQuestion[];
};

const route = useRoute();
const router = useRouter();
const space = computed(() => (route.params.space as string) || state.space);
const slug = computed(() => {
  const s = route.params.slug;
  return Array.isArray(s) ? s.join("/") : s || "";
});
const nav = ref<NavNode[]>([]);
const pages = ref<PageSummary[]>([]);
const aliases = ref<string[]>([]);
const stalePageList = ref<StalePage[]>([]);
const upkeep = ref<Upkeep | null>(null);
const page = ref<PageData | null>(null);
const notFound = ref(false);
/** A person card (`personal` → `people/…`, written by work-state): its shared profile goes under it. */
const personCard = computed(() => space.value === "personal" && !!page.value?.slug.startsWith("people/") && page.value.slug.split("/").length === 2);
const toc = ref<{ id: string; text: string; level: number }[]>([]);
const filter = ref("");
const runs = ref<Run[]>([]);
const editing = ref(false);
const draft = ref({ title: "", summary: "", body: "", kind: "" });
const rewriteOpen = ref(false);
const rewriteNote = ref("");
const planOpen = ref(false);
const newOpen = ref(false);
const newPage = ref({ title: "", question: "", outline: "", slug: "", folder: "", kind: "guide" });
const planFocus = ref("");
const navOpen = ref(false);
const version = ref<{ hash: string; diff: string } | null>(null);
// Open questions of the space's pages (writers only: readers get a 403 and see nothing).
const questionCount = ref(0);
const lapsedCount = ref(0);
const questionsOpen = ref(route.query.questions === "1");
watch(() => route.query.questions, (v) => v === "1" && (questionsOpen.value = true));
let questionLoad = 0;
async function loadQuestionCount() {
  const seq = ++questionLoad;
  const selected = space.value;
  try {
    const r = await get<{ counts: Record<string, number>; lapsed: number }>(`/api/wiki/${selected}/questions`);
    if (seq !== questionLoad || selected !== space.value) return;
    questionCount.value = Object.values(r.counts).reduce((a, b) => a + b, 0);
    lapsedCount.value = r.lapsed;
  } catch {
    if (seq !== questionLoad || selected !== space.value) return;
    questionCount.value = 0;
    lapsedCount.value = 0;
  }
}
watch(space, loadQuestionCount, { immediate: true });
function openQuestionPage(slug: string) {
  questionsOpen.value = false;
  void router.push(`/wiki/${space.value}/${slug}`);
}
function closeQuestions() {
  questionsOpen.value = false;
  void loadQuestionCount();
  if (route.query.questions) void router.replace({ query: {} });
}
async function correctPage() {
  const selected = space.value, target = page.value;
  if (!target) return;
  const answer = await promptDialog("这页有错", {
    message: `指出《${target.meta.title}》的一处错误。助理会修改这页，排查同类错误，以后的核对也会记住。`,
    fields: [{ id: "wrong", label: "哪里不对", value: "", required: true, maxLength: 4000 }, { id: "right", label: "应该是什么", value: "", required: true, maxLength: 4000 }],
    okText: "指正并排查",
  });
  if (!answer) return;
  await post(`/api/wiki/${selected}/corrections`, { slug: target.slug, ...answer });
  toast("已安排修改和同类排查");
}

if (!route.params.space) router.replace(`/wiki/${state.space}`);
else if (route.params.space !== state.space && state.spaces.some((x) => x.id === route.params.space)) state.space = route.params.space as string;
watch(
  () => state.space,
  (s) => {
    if (s !== route.params.space) router.push(`/wiki/${s}`);
  },
);

const spaceLoading = ref(true);
const pageLoading = ref(false);
let spaceSeq = 0, pageSeq = 0, spaceWatchSeq = 0;
async function loadSpace() {
  const seq = ++spaceSeq, selected = space.value;
  const r = await get<{ nav: NavNode[]; pages: PageSummary[]; aliases: string[]; stalePages: StalePage[]; upkeep: Upkeep }>(`/api/wiki/${space.value}`);
  if (seq !== spaceSeq || selected !== space.value) return;
  nav.value = r.nav;
  pages.value = r.pages;
  aliases.value = r.aliases;
  stalePageList.value = r.stalePages;
  upkeep.value = r.upkeep;
  const active = (await get<{ runs: Run[] }>(`/api/runs?space=${selected}&limit=30`)).runs.filter((x) => x.kind.startsWith("wiki-") && ["queued", "running"].includes(x.status));
  if (seq === spaceSeq && selected === space.value) runs.value = active;
}
async function loadPage() {
  const seq = ++pageSeq, selected = space.value;
  const current = () => seq === pageSeq && selected === space.value;
  editing.value = false;
  version.value = null;
  notFound.value = false;
  const target = slug.value || (pages.value.some((p) => p.slug === "index") ? "index" : "");
  if (!target) { page.value = null; pageLoading.value = false; return; }
  if (!page.value || page.value.slug !== target) pageLoading.value = true;
  try {
    const result = await get<PageData>(`/api/wiki/${selected}/page/${target}`);
    if (!current()) return;
    page.value = result;
    // A page that moved opens at its new path.
    if (slug.value && page.value.slug !== slug.value) void router.replace(`/wiki/${space.value}/${page.value.slug}`);
  } catch {
    if (!current()) return;
    page.value = null;
    notFound.value = true;
  } finally {
    if (current()) pageLoading.value = false;
  }
}
watch(
  space,
  async () => {
    const selected = space.value, seq = ++spaceWatchSeq;
    ++pageSeq;
    page.value = null;
    spaceLoading.value = true;
    try {
      await loadSpace();
    } finally {
      if (seq === spaceWatchSeq && selected === space.value) spaceLoading.value = false;
    }
    if (seq === spaceWatchSeq && selected === space.value) await loadPage();
  },
  { immediate: true },
);
watch(slug, loadPage);

// A busy instance sends many page and run events (any run, any space): reload the tree at most once a few seconds.
let reload: ReturnType<typeof setTimeout> | null = null;
const reloadSpace = () => (reload ??= setTimeout(() => ((reload = null), void loadSpace()), 3000));
const off = onServerEvent((e) => {
  if (e.type === "changed" && e.entity === "page" && e.spaceId === space.value) {
    reloadSpace();
    if (page.value && e.id === page.value.id && !editing.value) void loadPage();
  }
  if (e.type === "run") reloadSpace();
});
onBeforeUnmount(() => (off(), reload && clearTimeout(reload)));

function onRendered(el: HTMLElement) {
  toc.value = [...el.querySelectorAll<HTMLElement>("h2, h3")].map((h) => ({ id: h.id, text: h.textContent ?? "", level: h.tagName === "H2" ? 2 : 3 }));
}
function jump(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// Old paths of moved pages count as existing, so a link to one is not shown as missing.
const slugs = computed(() => [...pages.value.map((p) => p.slug), ...aliases.value]);
const currentSlug = computed(() => page.value?.slug ?? "");
const hasHome = computed(() => pages.value.some((p) => p.slug === "index"));
const staleSources = computed(() => page.value?.context.sources.filter((s) => s.stale || s.deleted) ?? []);
const titles = computed(() => Object.fromEntries(pages.value.map((p) => [p.slug, p.title])));
const pageStale = computed(() => !!page.value && stalePageList.value.some((p) => p.slug === page.value!.slug));
type Folder = { path: string; title: string; slug?: string; count: number; depth: number };
const folders = computed(() => {
  const out: Folder[] = [];
  const walk = (ns: NavNode[], depth: number) => {
    for (const n of ns) {
      if (n.folder === undefined) continue;
      out.push({ path: n.folder, title: n.title, slug: n.slug, count: n.count ?? 0, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(nav.value, 0);
  return out;
});
// The folders above the page: a name, linked when the folder has an index page of its own.
const crumbs = computed(() => {
  const parts = currentSlug.value.split("/").slice(0, -1);
  return parts.map((_, i) => {
    const path = parts.slice(0, i + 1).join("/");
    const f = folders.value.find((x) => x.path === path);
    return { title: f?.title ?? parts[i], slug: f?.slug };
  });
});
const topFolders = computed(() => nav.value.filter((n) => n.folder !== undefined));
const topPages = computed(() => nav.value.filter((n) => n.folder === undefined && n.slug));
const tree = ref<InstanceType<typeof WikiTree>>();
function showFolder(path: string) {
  navOpen.value = true;
  tree.value?.openFolder(path);
}

/**
 * Page kinds this space can use (`GET /api/wiki/kinds`): the built-in ones and those plugins add,
 * each with when to use it. A page whose plugin kind is gone keeps the kind's name as it was.
 */
type PageKind = { kind: string; label: string; describe: string; plugin: string | null; hasTemplate: boolean; /** With `templates=1` (an older server leaves it out). */ template?: string | null };
const kinds = ref<PageKind[]>([]);
let kindsSeq = 0;
watch(space, async (s) => {
  const seq = ++kindsSeq;
  try {
    const list = await get<PageKind[]>(`/api/wiki/kinds?space=${encodeURIComponent(s)}&templates=1`);
    if (seq === kindsSeq) kinds.value = list;
  } catch {
    if (seq === kindsSeq) kinds.value = [];
  }
}, { immediate: true });
const kindOf = (k?: string) => (k ? kinds.value.find((x) => x.kind === k) : undefined);
const kindLabel = (k?: string) => kindOf(k)?.label ?? k ?? "";
function kindOptions(current?: string) {
  const list = kinds.value.map((k) => ({ value: k.kind, label: k.label, hint: k.plugin ? `${k.describe}（插件 ${k.plugin}）` : k.label === k.describe ? k.kind : k.describe }));
  if (current && !kinds.value.some((k) => k.kind === current)) list.push({ value: current, label: current, hint: "插件已停用，照原样保留" });
  return list;
}
/** The kind's template, offered only into an empty body (it never replaces what is written). */
const draftTemplate = computed(() => (draft.value.body.trim() ? "" : kindOf(draft.value.kind)?.template ?? ""));
function useTemplate() {
  if (draft.value.body.trim() || !draftTemplate.value) return;
  draft.value.body = draftTemplate.value;
}
function startEdit() {
  if (!page.value) return;
  draft.value = { title: page.value.meta.title, summary: page.value.meta.summary ?? "", body: page.value.body, kind: page.value.meta.kind ?? "" };
  editing.value = true;
}
async function saveEdit() {
  if (!page.value) return;
  try {
    await put(`/api/wiki/${space.value}/page/${page.value.slug}`, { title: draft.value.title, summary: draft.value.summary, body: draft.value.body, kind: draft.value.kind || page.value.meta.kind });
  } catch (e) {
    return toast((e as Error).message, "error");
  }
  toast("已保存（已记入页面历史）", "ok");
  await loadPage();
}
async function remove() {
  if (!page.value || !(await confirmDialog(`删除页面「${page.value.meta.title}」？`, { message: "历史仍保留在 Git 中。", okText: "删除", danger: true }))) return;
  await del(`/api/wiki/${space.value}/page/${page.value.slug}`);
  router.push(`/wiki/${space.value}`);
}
async function rewrite() {
  if (!page.value) return;
  const p = page.value;
  await post(`/api/wiki/${space.value}/write`, {
    slug: p.slug,
    title: p.meta.title,
    kind: p.meta.kind ?? "guide",
    question: p.meta.summary || p.meta.title,
    outline: "",
    entry_points: p.context.sources.map((s) => s.uri),
    instructions: rewriteNote.value || undefined,
  });
  rewriteOpen.value = false;
  rewriteNote.value = "";
  toast("已安排重写，完成后自动刷新", "ok");
  void loadSpace();
}
async function createPage() {
  const name = newPage.value.slug.trim() || newPage.value.title.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60);
  const slug = name.includes("/") || !newPage.value.folder ? name : `${newPage.value.folder}/${name}`;
  await post(`/api/wiki/${space.value}/write`, { slug, title: newPage.value.title, question: newPage.value.question, outline: newPage.value.outline, kind: newPage.value.kind || "guide", entry_points: [] });
  newOpen.value = false;
  newPage.value = { title: "", question: "", outline: "", slug: "", folder: "", kind: "guide" };
  toast("助理开始调查并写作这一页", "ok");
  void loadSpace();
}
async function plan() {
  await post(`/api/wiki/${space.value}/plan`, { focus: planFocus.value || undefined, autoWrite: true });
  planOpen.value = false;
  toast("助理开始调查并规划目录，之后会逐页写作", "ok");
  void loadSpace();
}
async function lint(slugs: string[] = []) {
  await post(`/api/wiki/${space.value}/lint`, slugs.length ? { pages: slugs } : {});
  toast(slugs.length === 1 ? "已安排检查这一页" : "已安排检查受影响的页面", "ok");
  void loadSpace();
}
async function organize() {
  try {
    await post(`/api/wiki/${space.value}/organize`);
    toast("助理开始整理目录：把散落的页面放进合适的目录", "ok");
    void loadSpace();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function movePage() {
  if (!page.value) return;
  const to = await promptDialog("移动页面", { message: "新路径：目录用 /，如 guides/overview。旧路径的链接会自动指到新位置。", value: page.value.slug, okText: "移动" });
  const target = to?.split("/").map((x) => x.trim()).filter(Boolean).join("/");
  if (!target || target === page.value.slug) return;
  try {
    await post(`/api/wiki/${space.value}/move`, { moves: [{ from: page.value.slug, to: target }] });
    toast("已移动", "ok");
    await loadSpace();
    await router.replace(`/wiki/${space.value}/${target}`);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const staleOpen = ref(false);
function toNotice() {
  navOpen.value = false;
  staleOpen.value = true;
}
// The page's "更多" menu: the less used actions, so the header keeps two buttons.
const moreOpen = ref(false);
const moreBox = ref<HTMLElement>();
const closeMore = (e: Event) => {
  if (moreOpen.value && !moreBox.value?.contains(e.target as Node)) moreOpen.value = false;
};
document.addEventListener("mousedown", closeMore);
onBeforeUnmount(() => document.removeEventListener("mousedown", closeMore));
function fromMore(fn: () => unknown) {
  moreOpen.value = false;
  void fn();
}
const canCorrect = computed(() => state.me?.wiki === null || !!state.me?.wiki?.includes(space.value));
/** 问法 are saved with the page as it is (its title, summary, kind and body), replacing the list. */
async function saveAsks(asks: string[]) {
  const p = page.value!;
  const saved = await savePageAsks({ space: space.value, slug: p.slug }, p, asks);
  if (page.value === p) p.meta = { ...p.meta, asks: saved };
  return saved;
}
/** Writing, planning, tidying and editing pages need 写 Wiki in this space (`state.me.wiki`, null = every space). */
const canWrite = computed(() => !state.me || state.me.wiki === null || !!state.me.wiki?.includes(space.value));
async function showVersion(hash: string) {
  if (!page.value) return;
  const v = await get<{ diff: string }>(`/api/wiki/${space.value}/page/${page.value.slug}?version=${hash}`);
  version.value = { hash, diff: v.diff };
}
const spaceName = computed(() => state.spaces.find((s) => s.id === space.value)?.name ?? space.value);
</script>

<template>
  <div class="wiki" :class="{ 'nav-open': navOpen }">
    <aside class="nav">
      <div class="nav-head">
        <div class="row">
          <strong class="ellipsis">{{ spaceName }}</strong>
          <span class="spacer" />
          <router-link :to="`/graph/${space}`" class="btn ghost sm icon" title="页面关系图"><Icon name="graph" :size="16" /></router-link>
          <template v-if="canWrite">
          <button class="btn ghost sm icon" title="写一页新文章" @click="newOpen = true"><Icon name="plus" :size="16" /></button>
          <button class="btn ghost sm icon" title="规划/更新目录" @click="planOpen = true"><Icon name="sparkles" :size="16" /></button>
          <button class="btn ghost sm icon" title="整理目录：把散落在顶层、挤在一起的页面放进合适的目录" aria-label="整理目录" @click="organize"><Icon name="folder" :size="16" /></button>
          </template>
        </div>
        <input v-model="filter" class="input filter" placeholder="筛选页面" aria-label="筛选页面" />
        <button v-if="stalePageList.length" class="nav-warn" type="button" @click="toNotice"><Icon name="alert" :size="13" />{{ stalePageList.length }} 页的材料已变化</button>
        <button v-if="state.me?.wiki === null || state.me?.wiki?.includes(space)" class="nav-warn" type="button" title="未决问题和本人指正" @click="questionsOpen = true"><Icon name="chat" :size="13" />未决问题 {{ questionCount }} · 本人指正<span v-if="lapsedCount"> · {{ lapsedCount }} 个已过期</span></button>
      </div>
      <div class="tree">
        <router-link v-if="hasHome" :to="`/wiki/${space}`" class="home" :class="{ on: currentSlug === 'index' }" @click="navOpen = false"><Icon name="home" :size="14" />首页</router-link>
        <WikiTree v-if="nav.length" ref="tree" :nodes="nav" :space="space" :current="currentSlug" :filter="filter" :total="pages.length" @navigate="navOpen = false" />
        <Skeleton v-if="spaceLoading && !pages.length" :rows="8" variant="lines" />
        <div v-else-if="!pages.length" class="muted small pad">还没有页面</div>
      </div>
      <div v-if="runs.length" class="running">
        <div class="section-title">进行中</div>
        <router-link v-for="r in runs" :key="r.id" :to="`/runs/${r.id}`" class="run-link small"><span class="spin" />{{ r.title }}</router-link>
      </div>
    </aside>

    <main class="content">
      <div class="mobile-bar row">
        <button class="btn sm" @click="navOpen = !navOpen"><Icon name="menu" :size="15" />目录</button>
        <button v-if="stalePageList.length" class="btn sm warn-btn" @click="toNotice"><Icon name="alert" :size="14" />{{ stalePageList.length }} 页材料已变化</button>
      </div>

      <WikiCoverage :key="space" :space="space" />

      <div v-if="(spaceLoading && !pages.length) || pageLoading" class="page-loading"><Skeleton variant="text" :rows="12" /></div>
      <div v-else-if="!pages.length && !page" class="empty">
        <Icon name="book" :size="36" />
        <h3>「{{ spaceName }}」还没有 Wiki</h3>
        <p>助理会先调查这个空间的全部材料（代码仓库会读入口、流程和测试），按用户问题规划一套目录，再逐页写作并引用原文。</p>
        <button v-if="canWrite" class="btn primary" @click="planOpen = true"><Icon name="sparkles" :size="16" />规划并生成 Wiki</button>
        <div v-if="runs.length" class="muted small" style="margin-top: 12px">已有 {{ runs.length }} 个整理任务在进行中。</div>
      </div>

      <div v-else-if="notFound" class="empty">
        <h3>页面不存在：{{ slug }}</h3>
        <p>可能还在写作中，或者链接指向了一个尚未创建的页面。</p>
        <router-link :to="`/wiki/${space}`" class="btn">返回目录</router-link>
      </div>

      <div v-else-if="!page" class="overview">
        <h1>{{ spaceName }}</h1>
        <div v-if="topFolders.length" class="cards">
          <div v-for="f in topFolders" :key="f.folder" class="card pad pcard folder-card">
            <router-link v-if="f.slug" :to="`/wiki/${space}/${f.slug}`" class="fname"><Icon name="folder" :size="15" />{{ f.title }}</router-link>
            <span v-else class="fname"><Icon name="folder" :size="15" />{{ f.title }}</span>
            <span class="muted small">{{ f.count }} 页<template v-if="f.stale"> · {{ f.stale }} 页材料已变化</template></span>
            <router-link v-for="c in f.children.filter((x) => x.folder === undefined && x.slug).slice(0, 4)" :key="c.slug" :to="`/wiki/${space}/${c.slug}`" class="small sub">{{ c.title }}</router-link>
            <button class="btn ghost sm more" type="button" @click="showFolder(f.folder!)">在目录里展开</button>
          </div>
        </div>
        <div v-if="topPages.length" class="section-title top-title">{{ topFolders.length ? "顶层页面" : "全部页面" }}</div>
        <div v-if="topPages.length" class="cards">
          <router-link v-for="n in topPages" :key="n.slug" :to="`/wiki/${space}/${n.slug}`" class="card pad pcard">
            <strong>{{ n.title }}</strong>
            <span class="muted small clamp">{{ pages.find((p) => p.slug === n.slug)?.summary }}</span>
          </router-link>
        </div>
      </div>

      <article v-else-if="editing" class="article editor">
        <input v-model="draft.title" class="input title-input" />
        <input v-model="draft.summary" class="input" placeholder="摘要：用户读完能得到什么" />
        <div v-if="kinds.length" class="kind-row">
          <span class="muted small">类型</span>
          <UiSelect v-model="draft.kind" size="sm" width="180px" aria-label="页面类型" :options="kindOptions(page.meta.kind)" placeholder="没有类型" />
          <span v-if="kindOf(draft.kind)?.plugin" class="muted small kind-why">{{ kindOf(draft.kind)?.describe }}</span>
          <button v-if="draftTemplate" type="button" class="btn ghost sm" title="把这个类型的模板填进下面空的正文" @click="useTemplate">用模板开始</button>
        </div>
        <textarea v-model="draft.body" class="textarea body-input" spellcheck="false" />
        <div class="row">
          <span class="muted small">支持 Markdown、[[页面链接]]、[说明](src:材料id#L1-L5) 引用、mermaid 图。</span>
          <span class="spacer" />
          <button class="btn" @click="editing = false">取消</button>
          <button class="btn primary" @click="saveEdit">保存</button>
        </div>
      </article>

      <article v-else class="article">
        <div class="crumbs muted small">
          <router-link :to="`/wiki/${space}`">{{ spaceName }}</router-link>
          <template v-for="c in crumbs" :key="c.title">
            / <router-link v-if="c.slug" :to="`/wiki/${space}/${c.slug}`">{{ c.title }}</router-link
            ><template v-else>{{ c.title }}</template>
          </template>
        </div>
        <h1 class="title">{{ page.meta.title }}</h1>
        <p v-if="page.meta.summary" class="lead">{{ page.meta.summary }}</p>
        <AsksEditor :key="page.slug" class="page-asks" :asks="page.meta.asks ?? []" :title="page.meta.title" :limit="ASK_LIMIT.page" :editable="canWrite" :save="saveAsks" />
        <div class="meta row wrap">
          <span v-if="page.meta.kind" class="badge kind-badge" :title="kindOf(page.meta.kind)?.describe ?? `类型 ${page.meta.kind}（提供它的插件停用了）`">{{ kindLabel(page.meta.kind) }}</span>
          <span class="muted small">更新于 {{ page.meta.updated ?? fmtTime(page.updatedAt, false) }}</span>
          <span v-if="page.context.sources.length" class="muted small">· 引用 {{ page.context.sources.length }} 份材料</span>
          <button
            v-if="staleSources.length"
            class="badge warn stale-badge"
            type="button"
            :disabled="!canWrite || !pageStale || upkeep?.running"
            :title="staleSources.map((s) => s.uri).join('\n') + (pageStale ? '\n点击让助理检查这页' : '')"
            @click="lint([page.slug])"
          >
            <Icon name="alert" :size="12" />{{ staleSources.length }} 份材料已变化<template v-if="pageStale && canWrite"> · 检查这页</template>
          </button>
          <span class="spacer" />
          <div v-if="canWrite" class="page-actions row">
            <button class="btn ghost sm" @click="startEdit"><Icon name="edit" :size="14" />编辑</button>
            <button class="btn ghost sm" @click="rewriteOpen = true"><Icon name="sparkles" :size="14" />让助理改写</button>
            <div ref="moreBox" class="more-wrap">
              <button class="btn ghost sm icon" title="更多" aria-label="更多操作" aria-haspopup="menu" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen"><Icon name="more" :size="15" /></button>
              <div v-if="moreOpen" class="more-menu" role="menu" @keydown.esc="moreOpen = false">
                <button v-if="canCorrect" role="menuitem" type="button" @click="fromMore(correctPage)">这页有错<span class="muted small">指出错误，助理修改并排查同类</span></button>
                <button v-if="page.slug !== 'index'" role="menuitem" type="button" @click="fromMore(movePage)">移动<span class="muted small">换个目录或路径</span></button>
                <button role="menuitem" type="button" class="danger" @click="fromMore(remove)">删除页面</button>
              </div>
            </div>
          </div>
        </div>
        <Markdown :source="page.body" :space="space" :holder="`page:${space}/${page.slug}`" :existing-pages="slugs" @rendered="onRendered" />
        <PersonProfile v-if="personCard" :key="page.slug" :slug="page.slug" />
        <footer v-if="page.context.backlinks.length" class="backlinks">
          <div class="section-title">链接到本页</div>
          <div class="row wrap">
            <router-link v-for="b in page.context.backlinks" :key="b.slug" :to="`/wiki/${b.spaceId}/${b.slug}`" class="badge">{{ b.title }}</router-link>
          </div>
        </footer>
      </article>
    </main>

    <aside v-if="page && !editing" class="rail">
      <div v-if="toc.length > 1" class="block">
        <div class="section-title">本页</div>
        <a v-for="t in toc" :key="t.id" href="#" class="toc" :class="`l${t.level}`" @click.prevent="jump(t.id)">{{ t.text }}</a>
      </div>
      <div v-if="page.context.sources.length" class="block">
        <div class="section-title">引用的材料</div>
        <a v-for="s in page.context.sources" :key="s.sourceId" href="#" class="src" :class="{ stale: s.stale, deleted: s.deleted }" :title="s.stale ? '写作后这份材料已变化' : s.grew ? '写作后又有了新消息（引用的那几行没变）' : s.uri" @click.prevent="openCitation({ kind: 'source', id: s.sourceId }, true)">
          <Icon :name="s.stale || s.deleted ? 'alert' : 'file'" :size="13" />
          <span class="ellipsis">{{ s.uri }}</span>
        </a>
      </div>
      <WikiChecks v-if="page.checks?.length" :checks="page.checks" class="block" />
      <div v-if="page.audit" class="block small">
        <strong>每晚抽检</strong>
        <p>{{ fmtTime(page.audit.at) }} · {{ ({ ok: '没问题', style: '只有写法问题', wrong: '有事实问题', unchecked: '没核完' } as Record<string, string>)[page.audit.verdict] }}</p>
        <a href="#/quality">查看抽检记录</a>
      </div>
      <div v-if="page.questions?.length" class="block">
        <div class="section-title">未决问题 {{ page.questions.length }}</div>
        <div v-for="q in page.questions.slice(0, 6)" :key="q.id" class="small pq">{{ q.question }}</div>
        <a href="#" class="small" @click.prevent="questionsOpen = true">查看和回答</a>
      </div>
      <div v-if="page.context.history.length" class="block">
        <div class="section-title">历史</div>
        <a v-for="h in page.context.history.slice(0, 8)" :key="h.hash" href="#" class="hist" @click.prevent="showVersion(h.hash)">
          <span class="small">{{ relTime(h.at) }}</span>
          <span class="muted small ellipsis">{{ h.message.replace(/^\w+: (update|create) [^\s]+ ?(— )?/, "") || "更新" }}</span>
        </a>
      </div>
    </aside>

    <WikiAttention v-if="staleOpen" :space="space" :pages="stalePageList" :titles="titles" :upkeep="upkeep" @check="lint" @close="staleOpen = false" />
    <WikiQuestions v-if="questionsOpen" :space="space" @close="closeQuestions" @open="openQuestionPage" />

    <div v-if="version" class="modal-overlay" @mousedown.self="version = null">
      <div class="modal">
        <header class="row"><strong>这次修改</strong><span class="spacer" /><button class="btn ghost sm icon" @click="version = null"><Icon name="x" /></button></header>
        <pre class="diff"><code v-for="(l, i) in version.diff.split('\n')" :key="i" :class="l.startsWith('+') ? 'add' : l.startsWith('-') ? 'rm' : ''">{{ l }}
</code></pre>
      </div>
    </div>

    <div v-if="rewriteOpen" class="modal-overlay" @mousedown.self="rewriteOpen = false">
      <div class="modal">
        <header class="row"><strong>让助理改写这一页</strong><span class="spacer" /><button class="btn ghost sm icon" @click="rewriteOpen = false"><Icon name="x" /></button></header>
        <p class="muted small">助理会重新调查原文，在现有内容基础上改进。可以写下哪里不清楚、想补充什么。</p>
        <textarea v-model="rewriteNote" class="textarea" rows="5" placeholder="例如：开头太抽象，先用一个真实请求走一遍；补充失败时怎么排查。" />
        <div class="row"><span class="spacer" /><button class="btn primary" @click="rewrite">开始改写</button></div>
      </div>
    </div>

    <div v-if="newOpen" class="modal-overlay" @mousedown.self="newOpen = false">
      <div class="modal">
        <header class="row"><strong>写一页新文章</strong><span class="spacer" /><button class="btn ghost sm icon" @click="newOpen = false"><Icon name="x" /></button></header>
        <p class="muted small">说清楚用户想弄明白什么，助理会在「{{ spaceName }}」的材料里调查后写作，并引用原文。</p>
        <label class="field"><span>标题</span><input v-model="newPage.title" class="input" placeholder="例如：一条飞书消息进来之后发生了什么" /></label>
        <div class="field">
          <span>放在哪个目录</span>
          <UiSelect v-model="newPage.folder" aria-label="目录" :options="[{ value: '', label: '顶层（之后由助理归类）' }, ...folders.map((f) => ({ value: f.path, label: f.path, hint: f.count + ' 页' }))]" />
        </div>
        <div v-if="kinds.length" class="field">
          <span>写成哪种页面</span>
          <UiSelect v-model="newPage.kind" aria-label="页面类型" :options="kindOptions()" />
          <span v-if="kindOf(newPage.kind)?.plugin" class="hint">{{ kindOf(newPage.kind)?.describe }}<template v-if="kindOf(newPage.kind)?.hasTemplate">助理会按这个类型的模板写。</template></span>
        </div>
        <label class="field"><span>用户问题</span><textarea v-model="newPage.question" class="textarea" rows="3" placeholder="用户读完应该能回答什么、能做什么" /></label>
        <label class="field"><span>讲解思路（可选）</span><textarea v-model="newPage.outline" class="textarea" rows="2" placeholder="例如：先用一个真实例子走完全流程，再讲设计取舍" /></label>
        <div class="row"><span class="spacer" /><button class="btn primary" :disabled="!newPage.title.trim() || !newPage.question.trim()" @click="createPage">开始写作</button></div>
      </div>
    </div>

    <div v-if="planOpen" class="modal-overlay" @mousedown.self="planOpen = false">
      <div class="modal">
        <header class="row"><strong>规划 Wiki 目录</strong><span class="spacer" /><button class="btn ghost sm icon" @click="planOpen = false"><Icon name="x" /></button></header>
        <p class="muted small">助理会调查「{{ spaceName }}」的材料，规划页面（概览、端到端流程、核心概念、修改指南等），然后逐页写作。已有页面会被考虑复用。</p>
        <label class="field"><span>用户与重点（可选）</span><textarea v-model="planFocus" class="textarea" rows="4" placeholder="例如：用户是刚加入的后端开发，重点是消息处理流程和怎么加一个新渠道。" /></label>
        <div class="row"><span class="spacer" /><button class="btn primary" @click="plan"><Icon name="sparkles" :size="15" />开始</button></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.kind-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.kind-why {
  flex: 1 1 200px;
  min-width: 0;
}
.kind-badge {
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.page-loading {
  max-width: 760px;
  margin: 0 auto;
  padding: 36px 32px;
}
.wiki {
  display: flex;
  min-height: 100%;
}
.nav {
  width: 250px;
  flex: none;
  border-right: 1px solid var(--line);
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-gutter: stable;
  padding: 14px 12px 20px 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.nav-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding: 0 4px;
}
.nav-head strong {
  min-width: 0;
}
.filter {
  height: 30px;
  padding: 4px 9px;
  font-size: 13px;
}
.tree {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1px;
}
.home {
  display: flex;
  gap: 7px;
  align-items: center;
  padding: 5px 8px;
  border-radius: 6px;
  color: var(--ink-2);
  font-size: 13.5px;
}
.home:hover {
  background: var(--hover);
  text-decoration: none;
}
.home.on {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.run-link {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 4px 8px;
  color: var(--ink-2);
}
.nav-warn {
  display: flex;
  gap: 6px;
  align-items: center;
  border: 1px solid color-mix(in srgb, var(--warn) 35%, var(--line));
  background: var(--warn-soft);
  color: var(--warn);
  border-radius: 6px;
  padding: 4px 8px;
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
}
.warn-btn {
  color: var(--warn);
}
.folder-card {
  align-content: start;
}
.fname {
  display: flex;
  gap: 6px;
  align-items: center;
  font-weight: 600;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.folder-card .sub {
  color: var(--ink-2);
  overflow-wrap: anywhere;
  padding-left: 21px;
}
.folder-card .more {
  justify-self: start;
  margin-top: 4px;
}
.top-title {
  margin: 22px 0 8px;
}
.running {
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.spin {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: spin 0.8s linear infinite;
  flex: none;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.pad {
  padding: 8px;
}
.content {
  flex: 1;
  min-width: 0;
  padding: 28px 40px 80px;
}
.article {
  max-width: 760px;
  margin: 0 auto;
}
.crumbs {
  margin-bottom: 10px;
}
.title {
  font-family: var(--serif);
  font-size: 32px;
  font-weight: 700;
  letter-spacing: -0.01em;
  margin-bottom: 10px;
  overflow-wrap: anywhere;
}
.lead {
  font-size: 16.5px;
  color: var(--ink-2);
  margin: 0 0 14px;
  line-height: 1.7;
}
.page-asks {
  margin: -4px 0 12px;
}
.stale-badge {
  border: 0;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.stale-badge:disabled {
  cursor: default;
}
.stale-badge:not(:disabled):hover {
  filter: brightness(0.96);
}
.page-actions {
  gap: 2px;
}
.more-wrap {
  position: relative;
}
.more-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  min-width: 220px;
  display: grid;
  padding: 4px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}
.more-menu button {
  display: grid;
  gap: 1px;
  text-align: left;
  border: 0;
  background: none;
  padding: 6px 10px;
  border-radius: 6px;
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.more-menu button:hover,
.more-menu button:focus-visible {
  background: var(--hover);
}
.more-menu .danger {
  color: var(--danger);
}
.meta {
  gap: 6px;
  padding-bottom: 14px;
  margin-bottom: 26px;
  border-bottom: 1px solid var(--line);
}
.backlinks {
  margin-top: 48px;
  padding-top: 18px;
  border-top: 1px solid var(--line);
}
.rail {
  width: 240px;
  flex: none;
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 32px 20px 20px 4px;
  display: grid;
  /* An auto column grows to the widest no-wrap line (a source uri) and overflow-x clips it. */
  grid-template-columns: minmax(0, 1fr);
  gap: 24px;
  align-content: start;
}
.toc {
  display: block;
  font-size: 12.5px;
  color: var(--ink-2);
  padding: 3px 0;
  line-height: 1.45;
}
.toc.l3 {
  padding-left: 12px;
  color: var(--muted);
}
.src span,
.hist span {
  min-width: 0;
}
.src,
.hist {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  color: var(--ink-2);
  padding: 3px 0;
  font-family: var(--mono);
  min-width: 0;
}
.hist {
  font-family: var(--sans);
  display: grid;
  gap: 0;
}
.pq {
  color: var(--ink-2);
  padding: 2px 0;
  overflow-wrap: anywhere;
}
.src.stale {
  color: var(--warn);
}
.src.deleted {
  color: var(--danger);
  text-decoration: line-through;
}
.overview {
  max-width: 900px;
  margin: 0 auto;
}
.overview h1 {
  font-family: var(--serif);
  margin-bottom: 20px;
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 12px;
}
.pcard {
  display: grid;
  gap: 4px;
  color: inherit;
}
.pcard:hover {
  text-decoration: none;
  border-color: var(--line-strong);
}
.clamp {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.editor {
  display: grid;
  gap: 10px;
}
.title-input {
  font-size: 22px;
  font-weight: 650;
}
.body-input {
  min-height: 60vh;
  font-family: var(--mono);
  font-size: 13px;
}
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.35);
  z-index: 55;
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 10vh;
}
.modal {
  width: min(620px, calc(100vw - 24px));
  max-height: 80vh;
  overflow: auto;
  background: var(--panel);
  border-radius: 14px;
  border: 1px solid var(--line);
  box-shadow: var(--shadow-lg);
  padding: 16px 18px;
  display: grid;
  gap: 12px;
}
.diff {
  font-size: 12px;
  background: var(--sunken);
  border-radius: 8px;
  padding: 10px;
  overflow: auto;
  margin: 0;
  max-height: 60vh;
}
.diff code {
  display: block;
  white-space: pre-wrap;
}
.diff .add {
  background: var(--ok-soft);
  color: var(--ok);
}
.diff .rm {
  background: var(--danger-soft);
  color: var(--danger);
}
.mobile-bar {
  display: none;
  margin-bottom: 12px;
}
@media (max-width: 1240px) {
  .rail {
    display: none;
  }
}
@media (max-width: 860px) {
  .nav {
    display: none;
  }
  .nav-open .nav {
    display: flex;
    position: fixed;
    z-index: 30;
    background: var(--bg);
    box-shadow: var(--shadow-lg);
    top: 0;
    left: 0;
  }
  .mobile-bar {
    display: flex;
  }
  .content {
    padding: 16px 16px 60px;
  }
  .title {
    font-size: 26px;
  }
}
</style>

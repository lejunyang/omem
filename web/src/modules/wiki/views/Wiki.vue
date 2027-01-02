<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import { del, get, post } from "../../../api";
import CopyReference from "../../../ui/citations/CopyReference.vue";
import { pageHref } from "../../../lib/wiki-references";
import Icon from "../../../ui/Icon.vue";
import RangeChoice from "../../../ui/RangeChoice.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import WikiAttention from "../components/WikiAttention.vue";
import WikiTree from "../components/WikiTree.vue";
import WikiChecks from "../components/WikiChecks.vue";
import WikiQuestions from "../components/WikiQuestions.vue";
import WikiNotices from "../components/WikiNotices.vue";
import WikiRecord from "../components/WikiRecord.vue";
import WikiCoverage from "../components/WikiCoverage.vue";
import OutlineEntry from "../components/outline/OutlineEntry.vue";
import OutlineHome from "../components/outline/OutlineHome.vue";
import OutlineSheet from "../components/outline/OutlineSheet.vue";
import SectionOpen from "../components/outline/SectionOpen.vue";
import GateSheet from "../components/gate/GateSheet.vue";
import ShelfEntry from "../components/shelf/ShelfEntry.vue";
import ShelfNote from "../components/shelf/ShelfNote.vue";
import { OUTLINE_KIND } from "../lib/outline";
import { useWikiOutline, useWikiPlanning } from "../lib/outline-state";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import WikiBodyEditor from "../components/WikiBodyEditor.vue";
import Markdown from "../../../ui/Markdown.vue";
import PersonProfile from "../../profiles/components/PersonProfile.vue";
import AsksEditor from "../../search/components/AsksEditor.vue";
import { ASK_LIMIT, savePageAsks } from "../../search/lib/asks";
import { fmtTime, openCitation, relTime, state, toast } from "../../../store";
import { capIn } from "../../../lib/caps";
import { bilingual } from "../../../lib/bilingual";
import { useWikiPage } from "../lib/wiki-page";
import { navTarget } from "../lib/wikiTree";

const {
  router, space, slug, canRead, canWrite, canReview, viewer, records, record, section, pages, stalePageList, upkeep, page, notFound, personCard, toc, filter, runs, editing,
  draft, startEdit, saveEdit, editProblem, resumeEdit, priorDraft, savingEdit, rewriteOpen, rewriteNote, planOpen, newOpen, newPage, planFocus, navOpen, version, questionCount,
  lapsedCount, questionsOpen, openQuestionPage, closeQuestions, correctPage, shelve, restored, spaceLoading, pageLoading, loadSpace,
  loadPage, onRendered, jump, slugs, currentSlug, hasHome, staleSources, titles, pageStale, folders, crumbs,
  topFolders, topPages, tree, showFolder, kinds, kindOf, kindLabel, kindOptions, draftTemplate, useTemplate,
} = useWikiPage();
const outline = useWikiOutline({ space: () => space.value, canRead: () => canRead.value, empty: () => !pages.value.length, plan: () => (planOpen.value = true) });
const PlanningSheet = defineAsyncComponent(() => import("../components/planning/PlanningSheet.vue"));
const planning = useWikiPlanning(() => canWrite.value && !!pages.value.length && !outline.sheet);
const ProposalDetail = defineAsyncComponent(() => import("../../improve/components/ProposalDetail.vue"));
const proposalId = ref("");
watch([space, canRead, viewer, () => outline.sheet], () => { proposalId.value = ""; });
function returnToOutline() {
  proposalId.value = "";
  void outline.load();
}
async function remove() {
  const before = page.value;
  if (!page.value || !(await confirmDialog(`删除页面「${page.value.meta.title}」？`, { message: "历史仍保留在 Git 中。", okText: "删除", danger: true }))) return;
  if (!canWrite.value || page.value !== before) return;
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
  if (!canWrite.value) return;
  await post(`/api/wiki/${space.value}/lint`, slugs.length ? { pages: slugs } : {});
  toast(slugs.length === 1 ? "已安排检查这一页" : "已安排检查受影响的页面", "ok");
  void loadSpace();
}
async function movePage() {
  if (!page.value) return;
  const before = page.value;
  const to = await promptDialog("移动页面", { message: "新路径：目录用 /，如 guides/overview。旧路径的链接会自动指到新位置。", value: page.value.slug, okText: "移动" });
  const target = to?.split("/").map((x) => x.trim()).filter(Boolean).join("/");
  if (!canWrite.value || page.value !== before || !target || target === page.value.slug) return;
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
const moreOpen = ref(false), gateOpen = ref(false);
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
watch(viewer, () => { moreOpen.value = staleOpen.value = gateOpen.value = false; });
/** 问法 are saved with the page as it is (its title, summary, kind and body), replacing the list. */
async function saveAsks(asks: string[]) {
  const p = page.value!;
  const saved = await savePageAsks({ space: space.value, slug: p.slug }, p, asks);
  if (page.value === p) p.meta = { ...p.meta, asks: saved };
  return saved;
}
async function showVersion(hash: string) {
  if (!page.value) return;
  const before = page.value;
  const v = await get<{ diff: string }>(`/api/wiki/${space.value}/page/${page.value.slug}?version=${hash}`);
  if (page.value === before) version.value = { hash, diff: v.diff };
}
const spaceName = computed(() => state.spaces.find((s) => s.id === space.value)?.name ?? space.value);
</script>

<template>
  <div class="wiki" :class="{ 'nav-open': navOpen }" :inert="!!planning.sheet || !!proposalId || (!!outline.sheet && !planOpen)">
    <aside v-if="canRead" class="nav">
      <div class="nav-head">
        <div class="row">
          <strong class="ellipsis">{{ spaceName }}</strong>
          <span class="spacer" />
          <router-link v-if="capIn('search.use', space)" :to="`/graph/${space}`" class="btn ghost sm icon" title="页面关系图"><Icon name="graph" :size="16" /></router-link>
          <template v-if="canWrite">
          <button class="btn ghost sm icon" title="写一页新文章" @click="newOpen = true"><Icon name="plus" :size="16" /></button>
          <button class="btn ghost sm icon" title="规划/更新目录" aria-label="规划/更新目录" :disabled="spaceLoading" @click="navOpen = false; pages.length ? planning.open() : outline.start()"><Icon name="sparkles" :size="16" /></button>
          <button v-if="pages.length" class="btn ghost sm icon" title="检查已有页面，再整理目录" aria-label="整理目录" @click="navOpen = false; outline.organize()"><Icon name="folder" :size="16" /></button>
          </template>
        </div>
        <input v-model="filter" class="input filter" placeholder="筛选页面" aria-label="筛选页面" />
        <WikiNotices :stale="stalePageList.length" :can-review="canReview" :open="questionCount" :lapsed="lapsedCount" @notice="toNotice" @review="questionsOpen = true" />
      </div>
      <div class="tree">
        <router-link v-if="hasHome" :to="`/wiki/${space}`" class="home" :class="{ on: currentSlug === 'index' }" @click="navOpen = false"><Icon name="home" :size="14" />首页</router-link>
        <OutlineEntry v-if="outline.note && (canWrite || outline.data?.count)" :note="outline.note" @click="navOpen = false; outline.open()" />
        <WikiTree v-if="records.tree.length" ref="tree" :nodes="records.tree" :space="space" :current="currentSlug" :filter="filter" :total="pages.length + records.records.length" @navigate="navOpen = false" />
        <Skeleton v-if="(spaceLoading || records.busy) && !records.tree.length" :rows="8" variant="lines" />
        <button v-else-if="records.error" class="btn ghost sm" @click="records.refresh">重新读取业务目录</button>
        <div v-else-if="!pages.length && !records.tree.length" class="muted small pad">还没有页面</div>
        <ShelfEntry v-if="canRead" :key="space" :space="space" :editable="canWrite" />
      </div>
      <div v-if="runs.length" class="running">
        <div class="section-title">进行中</div>
        <router-link v-for="r in runs" :key="r.id" :to="`/runs/${r.id}`" class="run-link small"><span class="spin" />{{ r.title }}</router-link>
      </div>
    </aside>

    <main class="content">
      <div v-if="canRead" class="mobile-bar row">
        <button class="btn sm" @click="navOpen = !navOpen"><Icon name="menu" :size="15" />目录</button>
        <button v-if="stalePageList.length" class="btn sm warn-btn" @click="toNotice"><Icon name="alert" :size="14" />{{ stalePageList.length }} 页材料已变化</button>
        <button v-if="pages.length && outline.note?.tone" class="btn sm warn-btn" @click="outline.open()">目录提纲{{ outline.note.text }}</button>
      </div>

      <WikiCoverage v-if="canReview" :key="viewer" :space="space" :editable="canWrite" />

      <div v-if="!canRead" class="empty">
        <button v-if="canReview" class="btn" @click="questionsOpen = true">{{ bilingual("查看未决问题和指正", "Review questions and corrections") }}</button>
        <p v-else>{{ bilingual("你没有这个空间的 Wiki 阅读权限。", "You cannot read the Wiki in this space.") }}</p>
      </div>
      <WikiRecord v-else-if="record" :key="viewer + slug" :space="space" :slug="slug" :rows="records.records" :busy="records.busy" :version="records.version" :error="records.error" @refresh="records.refresh" @rendered="onRendered" />
      <SectionOpen v-else-if="section" :key="viewer + section" :id="section" :space="space" :slugs="slugs" :editable="canWrite" @edit="outline.edit(section)" @file="outline.file" />
      <div v-else-if="((spaceLoading || records.busy) && !pages.length && !records.tree.length) || pageLoading" class="page-loading"><Skeleton variant="text" :rows="12" /></div>
      <OutlineHome v-else-if="!pages.length && !page && !records.tree.length" :space="space" :name="spaceName" :outline="outline.data" :error="outline.error" :editable="canWrite" :manage="outline.manage" :running="runs.length" @changed="outline.load" @plan="planOpen = true" @open="outline.open" @review="proposalId = $event" />
      <div v-else-if="notFound" class="empty">
        <h3>页面不存在：{{ slug }}</h3>
        <p>可能还在写作中，或者链接指向了一个尚未创建的页面。</p>
        <router-link :to="`/wiki/${space}`" class="btn">返回目录</router-link>
      </div>

      <div v-else-if="!page" class="overview">
        <h1>{{ spaceName }}</h1>
        <div v-if="topFolders.length" class="cards">
          <div v-for="f in topFolders" :key="f.folder" class="card pad pcard folder-card">
            <router-link v-if="navTarget(f)" :to="`/wiki/${space}/${navTarget(f)}`" class="fname"><Icon name="folder" :size="15" />{{ f.title }}</router-link>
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
        <div v-if="editProblem" class="edit-conflict" role="alert">
          <span>页面有变化，刚才的修改还在下面。读入新版后，可以对照这份草稿合并。</span>
          <button type="button" class="btn sm" :disabled="savingEdit" @click="resumeEdit">读入新版并保留草稿</button>
        </div>
        <details v-if="priorDraft" class="edit-conflict" open>
          <summary>上次未保存的草稿，合并到下方新版后再保存</summary>
          <pre>{{ priorDraft }}</pre>
        </details>
        <input v-model="draft.title" class="input title-input" />
        <input v-model="draft.summary" class="input" placeholder="摘要：用户读完能得到什么" />
        <div v-if="kinds.length" class="kind-row">
          <span class="muted small">类型</span>
          <UiSelect v-model="draft.kind" size="sm" width="180px" aria-label="页面类型" :options="kindOptions(page.meta.kind)" placeholder="没有类型" />
          <span v-if="kindOf(draft.kind)?.plugin" class="muted small kind-why">{{ kindOf(draft.kind)?.describe }}</span>
          <button v-if="draftTemplate" type="button" class="btn ghost sm" title="把这个类型的模板填进下面空的正文" @click="useTemplate">用模板开始</button>
        </div>
        <WikiBodyEditor v-model="draft.body" :space="space" :slug="page.slug" />
        <div class="row">
          <span class="spacer" />
          <button class="btn" @click="editing = false">取消</button>
          <button class="btn primary" :disabled="savingEdit || editProblem" @click="saveEdit">保存</button>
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
        <ShelfNote v-if="page.shelved" :space="space" :slug="page.slug" :shelved="page.shelved" :editable="canWrite" @restored="restored" />
        <AsksEditor :key="page.slug" class="page-asks" :asks="page.meta.asks ?? []" :title="page.meta.title" :limit="ASK_LIMIT.page" :editable="canWrite && !page.shelved" :save="saveAsks" />
        <RangeChoice v-if="!page.shelved" class="page-asks" kind="page" :id="page.id" :space-id="page.spaceId" :visibility="page.meta.visibility" @changed="page.meta.visibility = $event ? 'private' : undefined" />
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
          <CopyReference label="复制页链" :href="pageHref(space, page.slug, $route.hash.slice(1))" />
          <div v-if="canWrite && !page.shelved" class="page-actions row">
            <button class="btn ghost sm" @click="startEdit"><Icon name="edit" :size="14" />编辑</button>
            <button class="btn ghost sm" @click="rewriteOpen = true"><Icon name="sparkles" :size="14" />让助理改写</button>
            <div ref="moreBox" class="more-wrap">
              <button class="btn ghost sm icon" title="更多" aria-label="更多操作" aria-haspopup="menu" :aria-expanded="moreOpen" @click="moreOpen = !moreOpen"><Icon name="more" :size="15" /></button>
              <div v-if="moreOpen" class="more-menu" role="menu" @keydown.esc="moreOpen = false">
                <button v-if="canWrite" role="menuitem" type="button" @click="fromMore(correctPage)">这页有错<span class="muted small">指出错误，助理修改并排查同类</span></button>
                <button v-if="page.slug !== 'index'" role="menuitem" type="button" @click="fromMore(movePage)">移动<span class="muted small">换个目录或路径</span></button>
                <button role="menuitem" type="button" @click="fromMore(() => (gateOpen = true))">找出不必单独成页的<span class="muted small">把这个空间看一遍，列出清单</span></button>
                <button v-if="page.slug !== 'index'" role="menuitem" type="button" @click="fromMore(shelve)">收起<span class="muted small">不再出现在目录和搜索里，随时能恢复</span></button>
                <button role="menuitem" type="button" class="danger" @click="fromMore(remove)">删除页面</button>
              </div>
            </div>
          </div>
        </div>
        <Markdown :source="page.body" :space="space" :wiki-slug="page.slug" :fragment="$route.hash.slice(1)" :holder="`page:${space}/${page.slug}`" :existing-pages="slugs" :page-titles="titles" @rendered="onRendered" />
        <PersonProfile v-if="personCard" :key="viewer + page.slug" :space="space" :slug="page.slug" />
        <footer v-if="page.context.backlinks.length" class="backlinks">
          <div class="section-title">链接到本页</div>
          <div class="row wrap">
            <router-link v-for="b in page.context.backlinks" :key="b.slug" :to="`/wiki/${b.spaceId}/${b.slug}`" class="badge">{{ b.title }}</router-link>
          </div>
        </footer>
      </article>
    </main>

    <aside v-if="(page && !editing) || (record && toc.length > 1)" class="rail">
      <div v-if="toc.length > 1" class="block">
        <div class="section-title">本页</div>
        <a v-for="t in toc" :key="t.id" href="#" class="toc" :class="`l${t.level}`" @click.prevent="jump(t.id)">{{ t.text }}</a>
      </div>
      <template v-if="page">
      <div v-if="page.context.sources.length" class="block">
        <div class="section-title">引用的材料</div>
        <a v-for="s in page.context.sources" :key="s.sourceId" href="#" class="src" :class="{ stale: s.stale, deleted: s.deleted }" :title="s.stale ? '写作后这份材料已变化' : s.grew ? '写作后又有了新消息（引用的那几行没变）' : s.uri" @click.prevent="openCitation({ kind: 'source', id: s.sourceId }, true)">
          <Icon :name="s.stale || s.deleted ? 'alert' : 'file'" :size="13" />
          <span class="ellipsis">{{ s.title || s.uri }}</span>
        </a>
      </div>
      <WikiChecks v-if="page.checks?.length" :checks="page.checks" class="block" />
      <div v-if="page.audit" class="block small">
        <strong>每晚抽检</strong>
        <p>{{ fmtTime(page.audit.at) }} · {{ ({ ok: '没问题', style: '有小问题', wrong: '有写错的', unchecked: '没核完' } as Record<string, string>)[page.audit.verdict] }}</p>
        <a href="#/quality">查看抽检记录</a>
      </div>
      <div v-if="canReview && page.questions?.length" class="block">
        <div class="section-title">未决问题 {{ page.questions.length }}</div>
        <div v-for="q in page.questions.slice(0, 6)" :key="q.id" class="small pq">{{ q.question }}</div>
        <a href="#" class="small" @click.prevent="questionsOpen = true">{{ canWrite ? "查看和回答" : bilingual("查看问题", "View questions") }}</a>
      </div>
      <div v-if="page.context.history.length" class="block">
        <div class="section-title">历史</div>
        <a v-for="h in page.context.history.slice(0, 8)" :key="h.hash" href="#" class="hist" @click.prevent="showVersion(h.hash)">
          <span class="small">{{ relTime(h.at) }}</span>
          <span class="muted small ellipsis">{{ h.message.replace(/^\w+: (update|create) [^\s]+ ?(— )?/, "") || "更新" }}</span>
        </a>
      </div>
      </template>
    </aside>

    <PlanningSheet v-if="planning.sheet" :key="viewer + planning.sheet" :space="space" :name="spaceName" :run="planning.sheet === '1' ? undefined : planning.sheet" @close="planning.show()" @open="planning.show" @started="loadSpace" />
    <ProposalDetail v-if="canRead && proposalId" :target="{ kind: OUTLINE_KIND, id: proposalId }" @close="returnToOutline" @changed="returnToOutline" @list="router.push('/evolution')" />
    <OutlineSheet v-else-if="outline.sheet && !planOpen" @review="proposalId = $event" :key="viewer" :space="space" :outline="outline.full" :organizing="outline.sheet === 'organize'" :filing="outline.sheet === 'file'" :focus="outline.focus" @started="loadSpace" :error="outline.error" :editable="canWrite" :manage="outline.manage" :pages="pages" :adding="outline.sheet === 'new'" @close="outline.close" @changed="outline.load" @plan="planOpen = true" />
    <GateSheet v-if="gateOpen" :key="space" :space="space" :pages="pages" @close="gateOpen = false" />
    <WikiAttention v-if="staleOpen" :editable="canWrite" :space="space" :pages="stalePageList" :titles="titles" :upkeep="upkeep" @check="lint" @close="staleOpen = false" />
    <WikiQuestions v-if="canReview && questionsOpen" :key="viewer" :space="space" :editable="canWrite" :can-read="canRead" @close="closeQuestions" @open="openQuestionPage" />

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

    <div v-if="canWrite && planOpen" class="modal-overlay" @mousedown.self="planOpen = false">
      <div class="modal">
        <header class="row"><strong>规划 Wiki 目录</strong><span class="spacer" /><button class="btn ghost sm icon" @click="planOpen = false"><Icon name="x" /></button></header>
        <p class="muted small">助理会调查「{{ spaceName }}」的材料，{{ outline.data?.count ? `按目录提纲的 ${outline.data.count} 个栏目规划页面` : "规划页面（概览、端到端流程、核心概念、修改指南等）" }}，{{ pages.length ? "然后逐页写作。已有页面会被考虑复用。" : "每个栏目先写一页样张，看过再写其余的。" }}</p>
        <label class="field"><span>用户与重点（可选）</span><textarea v-model="planFocus" class="textarea" rows="4" placeholder="例如：用户是刚加入的后端开发，重点是消息处理流程和怎么加一个新渠道。" /></label>
        <div class="row"><span class="spacer" /><button class="btn primary" @click="plan"><Icon name="sparkles" :size="15" />{{ pages.length ? "规划并写作" : "规划并写样张" }}</button></div>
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
.edit-conflict {
  padding: 12px;
  background: var(--warn-soft);
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.edit-conflict pre { max-height: 35vh; overflow: auto; white-space: pre-wrap; }
.editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}
.title-input {
  font-size: 22px;
  font-weight: 650;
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

import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { recordPath, useRecordTree } from "./record-tree";
import { useRoute, useRouter } from "vue-router";
import { ApiError, get, onServerEvent, post, put, type Run } from "../../../api";
import type { StalePage, Upkeep } from "../components/WikiAttention.vue";
import WikiTree from "../components/WikiTree.vue";
import type { CheckRecord } from "../components/WikiChecks.vue";
import type { WikiQuestion } from "../components/WikiQuestions.vue";
import { promptDialog } from "../../../lib/dialog";
import { shelvePage, type Shelved } from "./shelf";
import { navTarget, sectionOf, type NavNode } from "./wikiTree";
import { accessKey, capIn, featureOn } from "../../../lib/caps";
import { resolveReference } from "../../../lib/cite-click";
import { pageHref, pageRoute } from "../../../lib/wiki-references";
import { state, toast } from "../../../store";

export function useWikiPage() {
  type PageSummary = { slug: string; title: string; summary: string; kind: string; updatedAt: string; staleSources: number };
  type PageData = {
    revision?: string;
    id: string;
    spaceId: string;
    slug: string;
    meta: { title: string; summary?: string; kind?: string; updated?: string; asks?: string[]; visibility?: "private" };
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
    /** 收起了：原来的链接还能打开，要改先恢复。 */
    shelved?: Shelved;
    /** Only for those who may review this space. */
    questions?: WikiQuestion[];
  };

  const route = useRoute();
  const router = useRouter();
  const space = computed(() => (route.params.space as string) || state.space);
  const enabled = computed(() => featureOn("wiki", "pages") && !!space.value);
  const canRead = computed(() => enabled.value && capIn("wiki.view", space.value));
  const canWrite = computed(() => canRead.value && (state.me?.wiki === null || !!state.me?.wiki?.includes(space.value)));
  // The questions and coverage routes check wiki.review.view alone (wiki.write grants it unless it is denied).
  const canReview = computed(() => enabled.value && capIn("wiki.review.view", space.value));
  const listed = computed(() => state.spaces.some(s => s.id === space.value));
  const viewer = computed(() => JSON.stringify([space.value, accessKey(), listed.value, canRead.value, canWrite.value, canReview.value]));
  let disposed = false;
  const slug = computed(() => {
    const s = route.params.slug;
    return Array.isArray(s) ? s.join("/") : s || "";
  });
  const nav = ref<NavNode[]>([]);
  const records = reactive(useRecordTree(space, viewer, computed(() => canRead.value && listed.value), nav));
  const record = computed(() => recordPath(slug.value));
  /** 打开的是一个栏目自己的那一页。 */
  const section = computed(() => sectionOf(slug.value));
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
  const draft = ref<{ base?: string; title: string; summary: string; body: string; kind: string }>({ title: "", summary: "", body: "", kind: "" });
  const editProblem = ref(false), savingEdit = ref(false), priorDraft = ref("");
  const editFields = (p: PageData) => ({ base: p.revision, title: p.meta.title, summary: p.meta.summary ?? "", body: p.body, kind: p.meta.kind ?? "" });
  function startEdit() {
    if (!page.value) return;
    draft.value = editFields(page.value);
    editing.value = true;
    editProblem.value = false;
    priorDraft.value = "";
  }
  watch(editing, on => { if (!on) { priorDraft.value = ""; editProblem.value = false; } });
  async function saveEdit() {
    const current = page.value, own = draft.value, selected = viewer.value;
    if (!current || savingEdit.value || editProblem.value) return;
    savingEdit.value = true;
    try {
      await put(`/api/wiki/${space.value}/page/${current.slug}`, { ...own, kind: own.kind || current.meta.kind });
      if (viewer.value !== selected || page.value !== current || draft.value !== own || !editing.value) return;
      toast("已保存（已记入页面历史）", "ok");
      await loadPage();
    } catch (e) {
      if (viewer.value !== selected || page.value !== current || draft.value !== own || !editing.value) return;
      if (e instanceof ApiError && e.status === 409) editProblem.value = true;
      else toast((e as Error).message, "error");
    } finally { savingEdit.value = false; }
  }
  async function resumeEdit() {
    const current = page.value, own = draft.value, selected = viewer.value;
    if (!current || savingEdit.value || !editProblem.value) return;
    savingEdit.value = true;
    try {
      const latest = await get<PageData>(`/api/wiki/${space.value}/page/${current.slug}`);
      if (viewer.value !== selected || page.value !== current || draft.value !== own || !editing.value) return;
      if (latest.id !== current.id || !latest.revision || latest.shelved) throw new Error("原页面已移走或收起，请先复制草稿再打开目标页面。");
      priorDraft.value = [priorDraft.value, [own.title, own.summary, kindLabel(own.kind), own.body].filter(Boolean).join("\n\n")].filter(Boolean).join("\n\n---\n\n");
      page.value = latest;
      draft.value = editFields(latest);
      editProblem.value = false;
    } catch (e) {
      if (viewer.value === selected && page.value === current) toast((e as Error).message, "error");
    } finally { savingEdit.value = false; }
  }
  const rewriteOpen = ref(false);
  const rewriteNote = ref("");
  const planOpen = ref(false);
  const newOpen = ref(false);
  const newPage = ref({ title: "", question: "", outline: "", slug: "", folder: "", kind: "guide" });
  const planFocus = ref("");
  const navOpen = ref(false);
  const version = ref<{ hash: string; diff: string } | null>(null);
  // Review access allows reading questions and corrections, without answering them.
  const questionCount = ref(0);
  const lapsedCount = ref(0);
  const questionsOpen = ref(route.query.questions === "1");
  watch(() => route.query.questions, (v) => v === "1" && (questionsOpen.value = true));
  let questionLoad = 0;
  async function loadQuestionCount() {
    const seq = ++questionLoad;
    if (disposed || !canReview.value) return;
    const selected = space.value;
    try {
      const r = await get<{ counts: Record<string, number>; lapsed: number }>(`/api/wiki/${selected}/questions?limit=0`);
      if (seq !== questionLoad || selected !== space.value) return;
      questionCount.value = Object.values(r.counts).reduce((a, b) => a + b, 0);
      lapsedCount.value = r.lapsed;
    } catch {
      if (seq !== questionLoad || selected !== space.value) return;
      questionCount.value = 0;
      lapsedCount.value = 0;
    }
  }
  watch(viewer, () => {
    questionCount.value = lapsedCount.value = 0;
    questionsOpen.value = canReview.value && route.query.questions === "1";
    void loadQuestionCount();
  }, { immediate: true });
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
    if (!answer || disposed || !canWrite.value || page.value !== target) return;
    await post(`/api/wiki/${selected}/corrections`, { slug: target.slug, ...answer });
    toast("已安排修改和同类排查");
  }
  async function shelve() {
    const selected = space.value, target = page.value;
    if (!target || !(await shelvePage(selected, target.slug, target.meta.title)) || disposed || page.value !== target) return;
    await Promise.all([loadSpace(), loadPage()]);
  }
  const restored = () => Promise.all([loadSpace(), loadPage()]);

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
    if (disposed || !canRead.value || !listed.value) return;
    const r = await get<{ nav: NavNode[]; pages: PageSummary[]; aliases: string[]; stalePages: StalePage[]; upkeep: Upkeep }>(`/api/wiki/${space.value}`);
    if (seq !== spaceSeq || selected !== space.value) return;
    nav.value = r.nav;
    pages.value = r.pages;
    aliases.value = r.aliases;
    stalePageList.value = r.stalePages;
    upkeep.value = r.upkeep;
    if (!capIn("runs.view", selected, { own: true })) return;
    const active = (await get<{ runs: Run[] }>(`/api/runs?space=${selected}&limit=30`)).runs.filter((x) => x.kind.startsWith("wiki-") && ["queued", "running"].includes(x.status));
    if (seq === spaceSeq && selected === space.value) runs.value = active;
  }
  async function loadPage() {
    const seq = ++pageSeq, selected = space.value;
    if (disposed || !enabled.value || (listed.value && !canRead.value)) return;
    const current = () => seq === pageSeq && selected === space.value;
    editing.value = false;
    version.value = null;
    notFound.value = false;
    if (record.value || section.value) {
      page.value = null;
      pageLoading.value = false;
      toc.value = [];
      return;
    }
    const target = slug.value || (pages.value.some((p) => p.slug === "index") ? "index" : "");
    if (!target) { page.value = null; pageLoading.value = false; return; }
    if (!page.value || page.value.slug !== target) pageLoading.value = true;
    try {
      // A bookmark can precede a space merge. Resolve it before asking for the
      // old tree, which no longer exists. Only the server can name the new page.
      if (!listed.value) {
        const ref = await resolveReference(pageHref(selected, target));
        if (!current()) return;
        if (ref.type !== "page" || ref.space === selected) { notFound.value = true; return; }
        await router.replace({ path: pageRoute(ref.space, ref.slug), hash: route.hash, query: route.query });
        return;
      }
      const result = await get<PageData>(`/api/wiki/${selected}/page/${target}`);
      if (!current()) return;
      if (result.spaceId !== selected) {
        await router.replace({ path: pageRoute(result.spaceId, result.slug), hash: route.hash, query: route.query });
        return;
      }
      page.value = result;
      // A page that moved opens at its new path.
      if (slug.value && page.value.slug !== slug.value) void router.replace({ path: `/wiki/${space.value}/${page.value.slug}`, hash: route.hash, query: route.query });
    } catch {
      if (!current()) return;
      page.value = null;
      notFound.value = true;
    } finally {
      if (current()) pageLoading.value = false;
    }
  }
  watch(
    viewer,
    async () => {
      const selected = space.value, seq = ++spaceWatchSeq;
      ++pageSeq;
      page.value = null;
      runs.value = [];
      nav.value = [];
      pages.value = [];
      aliases.value = [];
      stalePageList.value = [];
      upkeep.value = version.value = null;
      pageLoading.value = editing.value = rewriteOpen.value = planOpen.value = newOpen.value = false;
      draft.value = { title: "", summary: "", body: "", kind: "" };
      rewriteNote.value = planFocus.value = "";
      newPage.value = { title: "", question: "", outline: "", slug: "", folder: "", kind: "guide" };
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
    if (e.type === "run" || e.type === "changed" && e.entity === "space" && e.id === space.value) reloadSpace();
  });
  onBeforeUnmount(() => {
    disposed = true;
    ++pageSeq; ++spaceSeq; ++questionLoad; ++spaceWatchSeq; ++kindsSeq;
    off();
    if (reload) clearTimeout(reload);
  });

  function onRendered(el: HTMLElement) {
    toc.value = [...el.querySelectorAll<HTMLElement>("h2, h3")].map((h) => ({ id: h.id, text: h.textContent ?? "", level: h.tagName === "H2" ? 2 : 3 }));
  }
  function jump(id: string) {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // Old paths of moved pages count as existing, so a link to one is not shown as missing.
  const slugs = computed(() => [...pages.value.map((p) => p.slug), ...aliases.value]);
  const currentSlug = computed(() => record.value || section.value ? slug.value : page.value?.slug ?? "");
  const hasHome = computed(() => pages.value.some((p) => p.slug === "index"));
  const staleSources = computed(() => page.value?.context.sources.filter((s) => s.stale || s.deleted) ?? []);
  const titles = computed(() => Object.fromEntries(pages.value.map((p) => [p.slug, p.title])));
  const pageStale = computed(() => !!page.value && stalePageList.value.some((p) => p.slug === page.value!.slug));
  type Folder = { path: string; title: string; slug?: string; /** 点它的名字打开哪里。 */ to?: string; count: number; depth: number };
  const folders = computed(() => {
    const out: Folder[] = [];
    const walk = (ns: NavNode[], depth: number) => {
      for (const n of ns) {
        if (n.folder === undefined) continue;
        out.push({ path: n.folder, title: n.title, slug: n.slug, to: navTarget(n), count: n.count ?? 0, depth });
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
      return { title: f?.title ?? parts[i], slug: f?.to };
    });
  });
  const topFolders = computed(() => records.tree.filter((n) => n.folder !== undefined));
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
  watch(viewer, async () => {
    const seq = ++kindsSeq, s = space.value;
    kinds.value = [];
    if (!canRead.value) return;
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

  return {
    router, space, slug, canRead, canWrite, canReview, viewer, nav, pages, stalePageList, upkeep, page, notFound, personCard, toc, filter, runs, editing,
    draft, startEdit, saveEdit, editProblem, resumeEdit, priorDraft, savingEdit, rewriteOpen, rewriteNote, planOpen, newOpen, newPage, planFocus, navOpen, version, questionCount,
    lapsedCount, questionsOpen, openQuestionPage, closeQuestions, correctPage, shelve, restored, spaceLoading, pageLoading, loadSpace,
    loadPage, onRendered, jump, slugs, currentSlug, hasHome, staleSources, titles, pageStale, folders, crumbs,
    topFolders, topPages, tree, showFolder, kinds, kindOf, kindLabel, kindOptions, draftTemplate, useTemplate, records, record, section,
  };
}

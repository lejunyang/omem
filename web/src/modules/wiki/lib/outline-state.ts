import { computed, onBeforeUnmount, reactive, ref, watch, type Ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent } from "../../../api";
import { state } from "../../../store";
import { entryNote, outlineSummary, type Outline, type OutlineSummary } from "./outline";

/** 能管这个空间：提纲提议和样张由他定。 */
export const managesSpace = (space: string) => state.me?.manages === null || !!state.me?.manages?.includes(space);

/** 一个空间的提纲和它走到哪一步；提议、样张、栏目有变化时自己重取。`on` 为假时不取。 */
export function useOutline(space: () => string, on: () => boolean, full: () => boolean = () => false) {
  const outline = ref<Outline | OutlineSummary | null>(null);
  const error = ref("");
  let seq = 0;
  async function load() {
    const mine = ++seq;
    if (!on()) return;
    try {
      const got = await get<Outline | OutlineSummary>(`/api/wiki/${encodeURIComponent(space())}/sections${full() ? "" : "?view=summary"}`);
      if (mine === seq) (outline.value = got), (error.value = "");
    } catch (e) {
      if (mine === seq) error.value = (e as Error).message;
    }
  }
  watch([space, on, full], ([id, enabled], previous) => {
    if (id !== previous[0] || !enabled) outline.value = null;
    error.value = "";
    void load();
  }, { immediate: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = onServerEvent((e) => {
    const mine = e.type === "ask" || (e.type === "run" && !!outline.value?.progress)
      || (e.type === "changed" && (e.entity === "space" ? e.id === space() : e.entity === "page" && e.spaceId === space()));
    if (mine) timer ??= setTimeout(() => { timer = undefined; void load(); }, 1000);
  });
  onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });
  return { outline, error, load };
}

/** Wiki 页用的：上面的提纲，加上开着没开着（地址里的 `?outline=1`，新建栏目用 `new`，检查已有页用 `organize`，归栏用 `file`，改一栏用 `edit:<栏目 id>`）。`empty`：还没有页面；`plan`：打开“规划”的弹窗。 */
export function useWikiOutline(page: { space: () => string; canRead: () => boolean; empty: () => boolean; plan: () => void }) {
  const route = useRoute(), router = useRouter();
  const sheet = computed(() => page.canRead() && typeof route.query.outline === "string" ? route.query.outline : "");
  const { outline, error, load } = useOutline(page.space, page.canRead, () => !!sheet.value);
  const data = computed(() => outline.value && outlineSummary(outline.value));
  const manage = computed(() => managesSpace(page.space()));
  const open = (adding = false) => void router.push({ query: { ...route.query, outline: adding ? "new" : "1" } });
  return reactive({
    data, error, load, manage, open,
    note: computed(() => data.value && entryNote(data.value, manage.value)),
    sheet,
    organize: () => void router.push({ query: { ...route.query, outline: "organize" } }),
    /** 从栏目自己那一页点“改这一栏”“去归栏”。 */
    edit: (section: string) => void router.push({ query: { ...route.query, outline: `edit:${section}` } }),
    file: () => void router.push({ query: { ...route.query, outline: "file" } }),
    focus: computed(() => /^edit:(.+)$/.exec(sheet.value)?.[1]),
    full: computed(() => outline.value && "sections" in outline.value ? outline.value : null),
    close() {
      const { outline: _, ...rest } = route.query;
      void router.replace({ query: rest });
    },
    /** 目录顶上的“规划”：还没有提纲的新空间，先来定提纲。 */
    start: () => (page.empty() && data.value && !data.value.count ? open() : page.plan()),
  });
}

/** 规划和选页写作的面板，也开在地址里：`?planning=1` 看最近一份，别的值是哪一次规划。`allowed`：现在能不能打开。 */
export function useWikiPlanning(allowed: () => boolean) {
  const route = useRoute(), router = useRouter();
  const at = (planning?: string) => ({ query: { ...route.query, planning }, hash: route.hash });
  return reactive({
    sheet: computed(() => allowed() && typeof route.query.planning === "string" ? route.query.planning : ""),
    open: () => void router.push(at("1")),
    show: (run?: string) => void router.replace(at(run)),
  });
}

/** 栏目里能列哪些现查的内容。`under`：要不要选目录，不能按目录挑的没有这一项。 */
export type ContentKind = { kind: string; label: string; statuses?: string[]; under?: boolean; hint?: string; off?: true };
/** 各类的名字和条件，整站取一次。 */
function once<T>(path: string) {
  const list = ref([]) as Ref<T[]>;
  let asked = false;
  return () => {
    if (!asked) {
      asked = true;
      get<T[]>(path).then(rows => { list.value = rows; }, () => { asked = false; });
    }
    return list;
  };
}
export const useContentKinds = once<ContentKind>("/api/wiki/contents");
/** 在一栏里怎么查，能分别说的各类。`in`：它算在哪一大类里。 */
export const useSearchKinds = once<{ name: string; label: string; in: string[] }>("/api/wiki/search-kinds");

export type PageKind = { kind: string; label: string; describe: string };
/** 空间能用的页面类型；列不出来时照存着的名字显示。 */
export function usePageKinds(space: () => string) {
  const kinds = ref<PageKind[]>([]);
  watch(space, async (s) => {
    const list = await get<PageKind[]>(`/api/wiki/kinds?space=${encodeURIComponent(s)}`).catch(() => []);
    if (s === space()) kinds.value = list;
  }, { immediate: true });
  return kinds;
}

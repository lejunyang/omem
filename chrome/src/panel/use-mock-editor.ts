import { computed, ref, shallowRef, toRaw, watch, type Ref } from "vue";
import { mockContentSchema, type MockContent, type MockInterface } from "../shared/mock/mock-set";
import type { MockRevision, MockSet, MockSnapshot } from "../shared/mock/mock-sync-types";
import { countDraftChanges, interfaceFromRequest, issueTarget, rebaseDraft } from "../shared/mock/panel/mock-view";
import { MockCommandError, type MockTabContext } from "../shared/mock/panel/use-mock-tab";

// DevTools 面板「Mock」页的编辑状态（稿子 panel-mock*）：选哪个集、它的草稿、改了几处、保存成新版本、冲突、校验、历史。
// 编辑是“草稿 → 保存成新版本”：草稿按集记在这里（App 里建一次，面板开着就一直在），切到网络页再回来、换个集再换回来都不丢；
// 保存时带上一版的版本号，别人先存了（409）就给“在新版本上重新套一次”（shared/mock/panel/mock-view.ts 的 rebaseDraft）。
// 读写都经后台（omem-mock:command），和侧边栏是同一份集和缓存。

export type MockEditorTab = "interfaces" | "axes" | "scenes" | "history";
export interface MockIssue {
  where: string;
  message: string;
}
interface Draft {
  /** 上一版（新建的集是 null）：比改了几处、保存时的 baseRevision、重新套都靠它 */
  base: MockSet | null;
  draft: MockSnapshot;
}
/** 还没存过的新集用这个 id 记草稿 */
export const NEW_SET = "__new__";

/** 一条真实请求（网络页的记录或后台的样本）：“用真实响应填”、透传后改的预览、“加到 Mock 集”都用它。 */
export interface RealResponse {
  method: string;
  url: string;
  status: number;
  mimeType?: string;
  body?: string;
  at: number;
  /** 网络页的记录正文还没读：要用时再读（DevTools 的 getContent，读一次就记在记录上） */
  load?: () => Promise<string | undefined>;
}

/** 接口的路径模式（/api/refunds/:id）能不能认出这个真实路径。 */
export function pathMatches(pattern: string, path: string): boolean {
  const parts = pattern.split("/");
  const real = path.split("/");
  return parts.length === real.length && parts.every((part, index) => (part.startsWith(":") ? real[index] !== "" : part === real[index]));
}

export function useMockEditor(mock: MockTabContext, deps: { inspectedUrl: Ref<string>; realResponses: () => Promise<RealResponse[]> }) {
  // 草稿是深层响应式的（界面直接改里面的字段）；断言回原类型是因为递归的 MockJson 会让 Vue 的类型解包展开不完（TS2589）。
  // 要克隆时先 toRaw：structuredClone 不认响应式代理。
  const drafts = ref(new Map<string, Draft>()) as unknown as Ref<Map<string, Draft>>;
  const selectedId = ref<string | null>(null);
  const tab = ref<MockEditorTab>("interfaces");
  const selectedInterface = ref<string | null>(null);
  const selectedVariant = ref<string | null>(null);
  const selectedAxis = ref<string | null>(null);
  const selectedScene = ref<string | null>(null);
  const issues = ref<MockIssue[]>([]);
  const serverError = ref("");
  const conflict = shallowRef<MockSet | null>(null);
  const clashes = ref<string[]>([]);
  const saving = ref(false);
  const loadingSet = ref(false);
  const savedNote = ref("");
  /** 新建集时存到哪里：空串是这台浏览器，否则是 omem 空间 id */
  const newSpace = ref<string>("");

  const current = computed<Draft | null>(() => (selectedId.value ? drafts.value.get(selectedId.value) ?? null : null));
  const draft = computed(() => current.value?.draft ?? null);
  const base = computed(() => current.value?.base ?? null);
  const dirty = computed(() => (current.value ? countDraftChanges(current.value.base, current.value.draft) : 0));
  const dirtyTotal = computed(() => {
    let count = 0;
    for (const item of drafts.value.values()) count += countDraftChanges(item.base, item.draft);
    return count;
  });

  /** 读一个集进来；已有草稿就沿用（不覆盖没保存的改动） */
  async function open(id: string | null): Promise<void> {
    selectedId.value = id;
    issues.value = [];
    serverError.value = "";
    conflict.value = null;
    clashes.value = [];
    if (!id || id === NEW_SET || drafts.value.has(id)) {
      return;
    }
    loadingSet.value = true;
    try {
      const set = await mock.command("get", { id });
      drafts.value.set(id, { base: set, draft: snapshot(set) });
    } catch (failure) {
      serverError.value = (failure as Error).message;
    } finally {
      loadingSet.value = false;
    }
  }

  function snapshot(set: MockSnapshot): MockSnapshot {
    const raw = toRaw(set);
    return structuredClone({ name: raw.name, sites: toRaw(raw.sites), repo: raw.repo, content: toRaw(raw.content) });
  }

  /** 编辑：对草稿做一次修改（回调里直接改），改完通知界面 */
  function edit(change: (draft: MockSnapshot) => void): void {
    const item = current.value;
    if (!item) return;
    change(item.draft);
    issues.value = [];
    savedNote.value = "";
  }

  /** 第一次打开：选这个标签页正在用的集，没有就选这个站点的第一个 */
  watch(
    () => [mock.currentSetId.value, mock.sets.value.map((set) => set.id).join()] as const,
    ([currentId]) => {
      if (selectedId.value && (selectedId.value === NEW_SET || mock.sets.value.some((set) => set.id === selectedId.value))) return;
      void open(currentId ?? mock.sets.value.find((set) => !set.revision || set.revision > 0)?.id ?? (drafts.value.has(NEW_SET) ? NEW_SET : null));
    },
    { immediate: true }
  );
  /** 集在别处存了新版本（侧边栏接受了提议、别人改了）：没改动的草稿跟着换成新版，有改动的留着等保存时处理冲突 */
  watch(
    () => mock.sets.value.map((set) => `${set.id}:${set.revision}`).join(),
    async () => {
      for (const set of mock.sets.value) {
        const item = drafts.value.get(set.id);
        if (!item?.base || item.base.revision === set.revision || set.revision === 0) continue;
        if (countDraftChanges(item.base, item.draft) === 0) {
          const fresh = await mock.command("get", { id: set.id }).catch(() => null);
          if (fresh) drafts.value.set(set.id, { base: fresh, draft: snapshot(fresh) });
            }
      }
    }
  );

  function discard(): void {
    const item = current.value;
    if (!item) return;
    if (!item.base) drafts.value.delete(selectedId.value!);
    else item.draft = snapshot(item.base);
    issues.value = [];
    conflict.value = null;
    clashes.value = [];
    if (!item.base) void open(mock.sets.value[0]?.id ?? null);
  }

  /** 发给后台前去掉响应式代理（消息按 JSON 序列化，代理本身可以，但值里的 undefined 字段要先去掉） */
  function plain(value: MockSnapshot): MockSnapshot {
    return JSON.parse(JSON.stringify(value)) as MockSnapshot;
  }

  /** 本地先按同一份 schema 校验，错误指到具体的接口、变体、场景 */
  function validate(content: MockContent): MockIssue[] {
    const result = mockContentSchema.safeParse(content);
    if (result.success) return [];
    return result.error.issues.slice(0, 20).map((issue) => ({ where: issueTarget(content, issue.path), message: issue.message }));
  }

  async function save(note = ""): Promise<boolean> {
    const item = current.value;
    if (!item || saving.value) return false;
    issues.value = validate(item.draft.content);
    if (!item.draft.name.trim()) issues.value.unshift({ where: "集的名字", message: "不能为空" });
    if (!item.draft.sites.length) issues.value.unshift({ where: "用在哪些站点", message: "至少写一个主机" });
    if (issues.value.length) return false;
    saving.value = true;
    serverError.value = "";
    try {
      let id = selectedId.value!;
      if (!item.base) {
        const saved = await mock.command("create", { space: newSpace.value || null, data: plain(item.draft) });
        drafts.value.delete(NEW_SET);
        id = saved.id;
        await mock.change({ kind: "sets", ids: [saved.id] }).catch(() => undefined);
        savedNote.value = `新建了「${item.draft.name}」`;
      } else {
        const saved = await mock.command("save", { id, baseRevision: item.base.revision, data: plain(item.draft), note: note || "在 DevTools 里编辑" });
        savedNote.value = `存成了第 ${saved.revision} 版`;
      }
      const fresh = await mock.command("get", { id });
      drafts.value.set(id, { base: fresh, draft: snapshot(fresh) });
      selectedId.value = id;
      conflict.value = null;
      clashes.value = [];
      return true;
    } catch (failure) {
      if (failure instanceof MockCommandError && failure.status === 409) conflict.value = failure.current ?? (await mock.command("get", { id: selectedId.value! }).catch(() => null));
      else serverError.value = (failure as Error).message;
      return false;
    } finally {
      saving.value = false;
    }
  }

  /** 冲突以后：以 omem 上现在那一版为底，把本人的改动重新套上去；同一项两边都改了的列出来让本人看 */
  function rebase(): void {
    const item = current.value;
    const latest = conflict.value;
    if (!item?.base || !latest) return;
    // rebaseDraft 里要 structuredClone，先拿到原始对象
    const result = rebaseDraft(JSON.parse(JSON.stringify(item.base)), JSON.parse(JSON.stringify(item.draft)), latest);
    item.base = latest;
    item.draft = result.draft;
    clashes.value = result.clashes;
    conflict.value = null;
  }

  async function revisions(): Promise<MockRevision[]> {
    const id = selectedId.value;
    if (!id || id === NEW_SET) return [];
    return mock.command("revisions", { id });
  }

  /** 回退：把指定的历史版另存为新版本；有没保存的改动时由界面先问 */
  async function revert(revision: number): Promise<void> {
    const item = current.value;
    const id = selectedId.value;
    if (!item?.base || !id) return;
    serverError.value = "";
    try {
      const saved = await mock.command("revert", { id, revision, baseRevision: item.base.revision });
      const fresh = await mock.command("get", { id });
      drafts.value.set(id, { base: fresh, draft: snapshot(fresh) });
      savedNote.value = `已回到第 ${revision} 版的内容，存成了第 ${saved.revision} 版`;
    } catch (failure) {
      if (failure instanceof MockCommandError && failure.status === 409) conflict.value = failure.current ?? null;
      else serverError.value = (failure as Error).message;
    }
  }

  /** 新建一个空的集（没保存前只在这里）：站点默认是被检查页面的主机 */
  function createNew(name = "新的 Mock 集"): void {
    let host = "";
    try {
      host = new URL(deps.inspectedUrl.value).hostname;
    } catch {
      host = "";
    }
    drafts.value.set(NEW_SET, {
      base: null,
      draft: { name, sites: host ? [{ host }] : [], repo: null, content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] } }
    });
    void open(NEW_SET);
  }

  /** 网络页“加到 Mock 集”：建一个接口和一个来自真实响应的变体，加进当前的集（没有集就新建一个），选中它 */
  async function addFromRequest(request: RealResponse): Promise<MockInterface | null> {
    if (!current.value) {
      if (selectedId.value === null && mock.sets.value.length) await open(mock.currentSetId.value ?? mock.sets.value[0].id);
      if (!current.value) createNew();
    }
    let added: MockInterface | null = null;
    edit((snapshot) => {
      added = interfaceFromRequest({ ...request, pageUrl: deps.inspectedUrl.value || undefined }, snapshot.content.interfaces);
      const same = snapshot.content.interfaces.find((api) => api.match.method === added!.match.method && api.match.path === added!.match.path && !api.match.operationName);
      if (same) {
        // 同一个接口已经有了：只加一个“真实”变体
        const id = same.variants.some((variant) => variant.id === "real") ? `real-${same.variants.length + 1}` : "real";
        same.variants.push({ ...added!.variants[0], id });
        selectedVariant.value = id;
        added = same;
      } else {
        snapshot.content.interfaces.push(added!);
        selectedVariant.value = added!.variants[0].id;
      }
    });
    tab.value = "interfaces";
    selectedInterface.value = (added as MockInterface | null)?.id ?? null;
    return added;
  }

  /** 这个接口最近一次的真实响应：网络页的记录和后台的采样里，方法一样、路径对得上的最新一条 */
  async function realFor(api: MockInterface): Promise<RealResponse | null> {
    const list = await deps.realResponses();
    const matches = list.filter((item) => {
      if (item.method.toUpperCase() !== api.match.method.toUpperCase()) return false;
      try {
        const url = new URL(item.url);
        return pathMatches(api.match.path, url.pathname) && (!api.match.host || api.match.host === url.hostname);
      } catch {
        return false;
      }
    });
    const best = matches.sort((a, b) => b.at - a.at)[0] ?? null;
    if (best && best.body === undefined && best.load) return { ...best, body: await best.load().catch(() => undefined) };
    return best;
  }

  return {
    mock,
    drafts,
    selectedId,
    tab,
    selectedInterface,
    selectedVariant,
    selectedAxis,
    selectedScene,
    current,
    draft,
    base,
    dirty,
    dirtyTotal,
    issues,
    serverError,
    conflict,
    clashes,
    saving,
    loadingSet,
    savedNote,
    newSpace,
    open,
    edit,
    discard,
    save,
    rebase,
    revisions,
    revert,
    createNew,
    addFromRequest,
    realFor
  };
}

export type MockEditor = ReturnType<typeof useMockEditor>;

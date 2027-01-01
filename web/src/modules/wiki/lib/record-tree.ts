import { computed, onBeforeUnmount, ref, watch, type Ref } from "vue";
import { get, onServerEvent } from "../../../api";
import { withRecordFolders, type NavNode } from "./wikiTree";
import type { RecordSummary } from "./records";

export const recordTitles = { definitions: "数据口径", profiles: "人物与群聊画像", lines: "工作线" };
export const recordPath = (path: string) => /^~(?:definitions|profiles|lines)(?:\/|$)/.test(path);
export const documentTag = (path: string) => path.match(/(~[0-9a-f]{12})$/)?.[1];

export function recordTree(rows: RecordSummary[]) {
  const tree: NavNode[] = [];
  for (const kind of ["definitions", "profiles", "lines"] as const) {
    const folder = "~" + kind;
    const group: NavNode = { folder, slug: folder, title: recordTitles[kind], count: 0, children: [] };
    const groups = new Map<string, NavNode>();
    for (const r of rows) {
      if (r.kind !== kind || !r.slug.startsWith(folder + "/")) continue;
      const leaf: NavNode = { slug: r.slug, title: r.title, children: [],
        keywords: [r.table, r.summary, ...r.keywords].filter(Boolean).join("\n").toLowerCase() };
      group.count!++;
      if (!r.group) { group.children.push(leaf); continue; }
      let part = groups.get(r.group);
      if (!part) {
        const sub = folder + "/" + r.group;
        part = { slug: sub, folder: sub, title: r.group, children: [] };
        groups.set(r.group, part);
        group.children.push(part);
      }
      part.children.push(leaf);
      part.count = part.children.length;
    }
    if (groups.size) group.children.sort((a, b) => a.title === "其他口径" ? 1 : b.title === "其他口径" ? -1 :
      (b.count ?? 0) - (a.count ?? 0) || a.title.localeCompare(b.title, "zh-CN"));
    if (group.count) tree.push(group);
  }
  return tree;
}

/** 普通页不用等画像和工作线。切换账号、空间时先清空，避免沿用上一空间的目录。 */
export function useRecordTree(space: Ref<string>, viewer: Ref<string>, enabled: Ref<boolean>, nav: Ref<NavNode[]>) {
  const records = ref<RecordSummary[]>([]);
  const busy = ref(false), error = ref(""), version = ref(0);
  const folders = computed(() => recordTree(records.value));
  const tree = computed(() => withRecordFolders(nav.value, folders.value));
  let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    if (!enabled.value) return;
    const mine = ++seq, token = viewer.value;
    busy.value = true;
    try {
      const rows = await get<RecordSummary[]>(`/api/wiki/${encodeURIComponent(space.value)}/records`);
      if (mine !== seq || token !== viewer.value) return;
      if (!Array.isArray(rows)) throw new Error("目录暂时无法打开");
      records.value = rows;
      error.value = "";
      version.value++;
    } catch (e) {
      if (mine !== seq || token !== viewer.value) return;
      records.value = [];
      error.value = (e as Error).message;
    } finally { if (mine === seq) busy.value = false; }
  }
  watch([viewer, enabled], () => {
    ++seq;
    clearTimeout(timer); timer = undefined;
    version.value = 0;
    records.value = [];
    error.value = "";
    busy.value = false;
    void refresh();
  }, { immediate: true, flush: "sync" });
  const changed = () => {
    if (!enabled.value || timer) return;
    timer = setTimeout(() => { timer = undefined; void refresh(); }, 3500);
  };
  const off = onServerEvent(e => {
    if (e.type === "changed" && (!e.spaceId || e.spaceId === space.value) &&
      ["source", "profile", "space", "item"].includes(e.entity)) changed();
  });
  const focus = () => { if (enabled.value && !busy.value) void refresh(); };
  window.addEventListener("focus", focus);
  onBeforeUnmount(() => { ++seq; clearTimeout(timer); off(); window.removeEventListener("focus", focus); });
  return { records, busy, error, version, tree, folders, refresh };
}

import { computed, ref } from "vue";
import { del, get, patch, post, type Memory, type MemoryFolder } from "../../../api";
import type { FolderSelection } from "../components/MemoryFolderTree.vue";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { navigationSpaces, state, toast } from "../../../store";
import type { Ref } from "vue";

export function useMemoryFolders(scope: Ref<"space" | "all">, memories: Ref<Memory[]>) {
  // ---- folders ----------------------------------------------------------------------
  const folders = ref<MemoryFolder[]>([]);
  const unfiled = ref<Record<string, number>>({});
  const sel = ref<FolderSelection>({ space: null, folder: undefined });
  const treeOpen = ref(false);
  const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
  const treeSpaces = computed(() => navigationSpaces.value
    .filter(s => scope.value === "all" || s.id === state.space)
    .map(({ id, name }) => ({ id, name })));
  const treeTotal = computed(() => folders.value.filter((f) => !f.path.includes("/")).reduce((a, f) => a + f.total, 0) + Object.values(unfiled.value).reduce((a, n) => a + n, 0));
  async function loadFolders() {
    const r = await get<{ folders: MemoryFolder[]; unfiled: Record<string, number> }>(`/api/memory-folders?view=memory${scope.value === "space" ? `&space=${encodeURIComponent(state.space)}` : ""}`).catch(() => null);
    if (r) (folders.value = r.folders), (unfiled.value = r.unfiled);
  }
  /** The space new folders and memories go to: the selected one, else the current space. */
  const targetSpace = computed(() => sel.value.space ?? state.space);
  const currentFolder = computed(() => (sel.value.space && typeof sel.value.folder === "string" ? folders.value.find((f) => f.spaceId === sel.value.space && f.path === sel.value.folder) ?? null : null));
  const selLabel = computed(() => {
    const { space, folder } = sel.value;
    if (!space) return "全部记忆";
    if (folder === null) return "未归档";
    return folder ? folder.split("/").pop()! : spaceName(space);
  });
  function select(s: FolderSelection) {
    sel.value = s;
    treeOpen.value = false;
  }
  async function newFolder() {
    const parent = sel.value.space === targetSpace.value && typeof sel.value.folder === "string" ? sel.value.folder : "";
    const name = await promptDialog("新建目录", { message: parent ? `建在「${parent}」下面。用 / 分隔可以一次建几层。` : `建在「${spaceName(targetSpace.value)}」的顶层。用 / 分隔可以一次建几层。`, placeholder: "如：项目A、生活/出行", okText: "下一步" });
    if (!name?.trim()) return;
    const description = await promptDialog("这个目录放什么？", { message: "一句话说明，助理归档时按它判断；可以留空。", placeholder: "如：项目 A 的发布、环境与值班约定", okText: "建好" });
    if (description === null) return;
    const r = await post<{ path: string }>("/api/memory-folders", { space: targetSpace.value, path: parent ? `${parent}/${name}` : name, description });
    await loadFolders();
    select({ space: targetSpace.value, folder: r.path });
  }
  async function describeFolder() {
    const f = currentFolder.value;
    if (!f) return;
    const v = await promptDialog("目录说明", { message: `「${f.path}」放哪一类记忆。助理归档时按它判断。`, value: f.description, okText: "保存" });
    if (v === null) return;
    await patch("/api/memory-folders", { space: f.spaceId, path: f.path, description: v });
    void loadFolders();
  }
  async function renameFolder() {
    const f = currentFolder.value;
    if (!f) return;
    const v = await promptDialog("改名或移动目录", { message: "写完整路径。改成已有的目录会把两个合并。", value: f.path, okText: "保存" });
    if (!v?.trim() || v.trim() === f.path) return;
    const r = await patch<{ path: string }>("/api/memory-folders", { space: f.spaceId, path: f.path, to: v });
    await loadFolders();
    select({ space: f.spaceId, folder: r.path });
  }
  async function removeFolder() {
    const f = currentFolder.value;
    if (!f) return;
    const parent = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    if (!(await confirmDialog(`删除目录「${f.path}」？`, { message: `其中的 ${f.total} 条记忆和子目录移到${parent ? `「${parent}」` : "顶层（记忆变为未归档）"}，记忆本身不会删除。`, okText: "删除", danger: true }))) return;
    await del(`/api/memory-folders?space=${encodeURIComponent(f.spaceId)}&path=${encodeURIComponent(f.path)}`);
    await loadFolders();
    select({ space: f.spaceId, folder: parent || undefined });
  }
  async function organize() {
    const r = await post<{ id: string }>("/api/memory-folders/organize", { space: targetSpace.value });
    toast(`已开始整理「${spaceName(targetSpace.value)}」的记忆目录，完成后这里会更新`, "ok", `#/runs/${r.id}`);
  }

  // Moving: a picker per memory, or drag cards onto the tree.
  const moving = ref<Memory | null>(null);
  const moveTo = ref("");
  const moveNew = ref("");
  const moveOptions = computed(() => [{ value: "", label: "未归档" }, ...folders.value.filter((f) => f.spaceId === moving.value?.spaceId).map((f) => ({ value: f.path, label: f.path, hint: `${f.total} 条` }))]);
  function startMove(m: Memory) {
    moving.value = m;
    moveTo.value = m.folder;
    moveNew.value = "";
  }
  async function moveMemories(space: string, ids: string[], folder: string) {
    const r = await post<{ moved: number }>("/api/memory-folders/move", { space, ids, folder });
    if (r.moved) toast(`已移到「${folder || "未归档"}」`, "ok");
    void loadFolders();
  }
  async function confirmMove() {
    const m = moving.value;
    if (!m) return;
    moving.value = null;
    await moveMemories(m.spaceId, [m.id], moveNew.value.trim() || moveTo.value);
  }
  function drag(e: DragEvent, m: Memory) {
    e.dataTransfer?.setData("application/x-omem-memories", m.id);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
  }
  function onTreeDrop(d: { space: string; folder: string; ids: string[] }) {
    const ids = d.ids.filter((id) => memories.value.find((m) => m.id === id)?.spaceId === d.space);
    if (!ids.length) return toast("只能在同一个空间里移动", "error");
    void moveMemories(d.space, ids, d.folder);
  }

  /** Memories grouped by the folder they sit in, named relative to the selected folder; its own come first, not filed last. */
  const groups = computed(() => {
    const base = typeof sel.value.folder === "string" ? sel.value.folder : "";
    const spaces = new Set(memories.value.map((m) => m.spaceId));
    const spaceRank = (id: string) => state.spaces.findIndex((s) => s.id === id);
    const map = new Map<string, { key: string; label: string; rank: [number, number, string]; ms: Memory[] }>();
    for (const m of memories.value) {
      const rel = !m.folder ? "" : base && m.folder.startsWith(base + "/") ? m.folder.slice(base.length + 1) : m.folder === base ? "" : m.folder;
      const own = !!m.folder && m.folder === base;
      const label = (spaces.size > 1 ? `${spaceName(m.spaceId)} · ` : "") + (!m.folder ? "未归档" : own ? selLabel.value : rel);
      const key = JSON.stringify([m.spaceId, m.folder]);
      const g = map.get(key) ?? { key, label, rank: [spaceRank(m.spaceId), !m.folder ? 2 : own ? 0 : 1, rel] as [number, number, string], ms: [] };
      g.ms.push(m);
      map.set(key, g);
    }
    return [...map.values()].sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2].localeCompare(b.rank[2], "zh-Hans-CN"));
  });
  /** Folders and their memories as one flat list, so long lists render only what is on screen. */
  const rows = computed(() => groups.value.flatMap((g) => [{ kind: "group" as const, key: `g:${g.key}`, label: g.label }, ...g.ms.map((m) => ({ kind: "memory" as const, key: m.id, m }))]));

  return {
    folders, unfiled, sel, treeOpen, spaceName, treeSpaces, treeTotal, loadFolders, targetSpace, currentFolder,
    selLabel, select, newFolder, describeFolder, renameFolder, removeFolder, organize, moving, moveTo, moveNew,
    moveOptions, startMove, confirmMove, drag, onTreeDrop, rows,
  };
}

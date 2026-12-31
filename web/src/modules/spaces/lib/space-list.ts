import { computed, ref } from "vue";
import type { Space } from "../../../api";
import { capIn, hasPerm } from "../../../lib/caps";
import { state } from "../../../store";
import { businessSpace, nestedSpaces } from "./spaces";

/** Choosing a directory of omem's machine takes the global 交办编码: a space role's does not. */
export const mayLink = () => hasPerm("code.delegate");
export const LINK_HINT = "关联仓库或本机目录是在运行 omem 的机器上选目录，要全局角色带“交办编码”；空间里的“编辑”“管理”带的不算。";

export function useSpaceList() {
  // ---- the list ----
  const filter = ref("");
  const showPersonal = ref(false);
  const filtering = computed(() => !!filter.value.trim());
  const matches = (s: Space) => !filtering.value || `${s.name} ${s.description} ${s.rootPath ?? ""}`.toLowerCase().includes(filter.value.trim().toLowerCase());
  const reposOf = (id: string) => state.spaces.filter((c) => c.parentId === id);
  /** Business spaces whose repositories are shown; kept in this browser. The chosen one's group opens by itself. */
  const OPEN_KEY = "omem.settings.spaces.open";
  const expanded = ref(new Set<string>((() => { try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as string[]; } catch { return []; } })()));
  function toggle(id: string) {
    const next = new Set(expanded.value);
    if (!next.delete(id)) next.add(id);
    expanded.value = next;
    try { localStorage.setItem(OPEN_KEY, JSON.stringify([...next])); } catch { /* private window */ }
  }
  const isOpen = (id: string) => filtering.value || expanded.value.has(id);
  const tree = computed(() => nestedSpaces(state.spaces.filter(x => x.kind !== "personal")));
  function reveal(id: string) {
    for (const p of tree.value.find(r => r.space.id === id)?.ancestors ?? []) expanded.value.add(p);
  }
  function businessParents(id?: string) {
    const options = [{ value: "", label: "顶层空间" }];
    const names = new Map(state.spaces.map(s => [s.id, s.name]));
    for (const { space: s, ancestors } of tree.value) {
      if (!businessSpace(s) || !capIn("space.manage", s.id) || (id && (s.id === id || ancestors.includes(id)))) continue;
      options.push({ value: s.id, label: [...ancestors.map(p => names.get(p)), s.name].join(" / ") });
    }
    return options;
  }
  const listed = computed(() => {
    const matched = new Set(tree.value.filter(r => matches(r.space)).map(r => r.space.id));
    const parents = new Set(tree.value.flatMap(r => matched.has(r.space.id) ? r.ancestors : []));
    let standalone = false;
    return tree.value.flatMap(({ space, ancestors, count }) => {
      if (!ancestors.every(isOpen) || !(matched.has(space.id) || parents.has(space.id) || ancestors.some(id => matched.has(id)))) return [];
      const standaloneHead = !ancestors.length && space.kind === "repo" && !standalone;
      if (standaloneHead) standalone = true;
      return [{ space, depth: ancestors.length, count, standaloneHead }];
    });
  });
  const personal = computed(() => state.spaces.filter((s) => s.kind === "personal" && matches(s)));
  const isRepo = (s: Space) => s.kind === "repo" && !!s.rootPath;
  /** Last folder of a repo path, without the hash suffix added to cloned repos. */
  const dirName = (p: string) => (p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p).replace(/-[0-9a-f]{12}$/, "");
  function summary(s: Space) {
    const parts = [`${s.sources ?? 0} 份材料`];
    if (s.pages) parts.push(`${s.pages} 页`);
    const repos = reposOf(s.id).length;
    if (repos) parts.push(`${repos} 个仓库`);
    return parts.join(" · ");
  }
  function submoduleTip(s: { settings?: Record<string, any> }) {
    const sm = s.settings?.submodules;
    if (!sm) return "";
    const failed = (sm.failed ?? []).map((f: { path: string; error: string }) => `${f.path}：${f.error}`);
    if (failed.length) return `拉取失败：\n${failed.join("\n")}`;
    if (!sm.managed && sm.ready < sm.total) return "其余子模块需要在仓库里运行 git submodule update --init --recursive";
    return "子模块都已检出并索引";
  }

  return {
    filter, showPersonal, filtering, reposOf, reveal, businessParents, toggle, isOpen, listed, personal, isRepo, dirName, summary,
    submoduleTip,
  };
}

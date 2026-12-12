import { ref } from "vue";
import { get, put, type Space } from "../../../api";
import { toast } from "../../../store";
import type { Ref } from "vue";

export function useRepoBranches(editing: Ref<Space | null>) {
  /** The branch the repository's own directory has checked out: delegations cut their work from it, and land on it when there is no origin. */
  const repoBranch = ref<{ current: string; pick: string; options: { value: string; label: string }[] } | null>(null);
  const switchingBranch = ref(false);
  async function loadRepoBranches(id: string) {
    const b = await get<{ current: string; branches: { name: string; remote: boolean }[] }>(`/api/spaces/${id}/branches`).catch(() => null);
    if (!b || editing.value?.id !== id) return;
    const local = b.branches.filter((x) => !x.remote).map((x) => x.name);
    const remoteOnly = b.branches.filter((x) => x.remote && !local.includes(x.name.replace(/^origin\//, ""))).map((x) => x.name.replace(/^origin\//, ""));
    repoBranch.value = { current: b.current, pick: b.current, options: [...local.map((n) => ({ value: n, label: n })), ...remoteOnly.map((n) => ({ value: n, label: `${n}（只在 origin）` }))] };
  }
  async function switchRepoBranch() {
    const s = editing.value, b = repoBranch.value;
    if (!s || !b || b.pick === b.current || switchingBranch.value) return;
    switchingBranch.value = true;
    try {
      await put(`/api/spaces/${s.id}/branches`, { current: b.pick });
      toast(`仓库目录切到了 ${b.pick}，正在重新导入`, "ok");
      await loadRepoBranches(s.id);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      switchingBranch.value = false;
    }
  }

  return { repoBranch, switchingBranch, loadRepoBranches, switchRepoBranch };
}

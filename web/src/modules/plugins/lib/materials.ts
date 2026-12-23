import { ref } from "vue";
import { get, post, put } from "../../../api";
import { toast } from "../../../store";

/** 处理材料的插件（docs/v2/context/capture-privacy.md 第 5 节）：设置页、账号页和重新处理共用的数据。 */
export type MaterialWords = { kinds: string[]; moments: string[]; can: string[] };
export type FilterSetting = { on: "off" | "all" | "spaces"; spaces: string[]; force: boolean; onError: "hold" | "pass"; before: boolean };
export type MaterialFilterView = {
  key: string; plugin: string; label: string; says: MaterialWords; running: boolean; redacts: boolean;
  setting: FilterSetting; count: number; averageMs?: number; hold?: { since: string; error: string; waits: boolean };
};
export type MyFilter = {
  key: string; plugin: string; label: string; says: MaterialWords; running: boolean; redacts: boolean;
  /** 本人打开的：null 是没打开；`spaces` 为 null 是所有内容。 */
  owner: { spaces: string[] | null; force: boolean } | null;
  mine: { on: boolean; before: boolean } | null; on: boolean;
};
export type SecretDo = "none" | "ask" | "mask";
export type SecretRule = { spaces: string[]; from: string[]; kinds: string[]; do: SecretDo; before: boolean };
export type Materials = { filters: Record<string, unknown>; order: string[]; judge: { use: "follow" | "one" | "local"; provider: string; model: string }; secrets: { rules: SecretRule[]; except: { domains: string[]; words: string[]; sources: string[] } } };

/** 一页上几个插件各有一张卡，只读一次。 */
const filters = ref<MaterialFilterView[] | null>(null), failed = ref(""), secrets = ref(0);
let asking: Promise<void> | null = null;
export function useMaterialFilters() {
  const load = () => (asking ??= get<{ filters: MaterialFilterView[]; secrets: number }>("/api/materials/filters")
    .then((r) => { filters.value = r.filters; secrets.value = r.secrets; failed.value = ""; }, (e) => { failed.value = (e as Error).message; }).finally(() => { asking = null; }));
  async function save(f: MaterialFilterView, patch: Partial<FilterSetting>, note: string) {
    try {
      await put(`/api/materials/filters/${encodeURIComponent(f.key)}`, patch);
      toast(note, "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
    await load();
  }
  /** 和前后换位置：先过的那个改完，后面的看到的是改过的。 */
  async function move(f: MaterialFilterView, by: -1 | 1) {
    const keys = (filters.value ?? []).map((x) => x.key), at = keys.indexOf(f.key);
    keys.splice(at + by, 0, ...keys.splice(at, 1));
    await put("/api/materials/order", { keys }).catch((e) => toast((e as Error).message, "error"));
    await load();
  }
  return { filters, secrets, failed, load, save, move };
}

export type Redo = { space: string | null; spaceName: string; source: string | null; byName: string; total: number; done: number; changed: number; removed: number; failed: number; lost: { id: string; title: string }[]; waits?: string; startedAt: string; finishedAt?: string };
export const redoStatus = () => get<{ redo: Redo | null; busy?: boolean }>("/api/materials/redo");
export const startRedo = (what: { space: string } | { source: string }) => post("/api/materials/redo", what);

import { computed, ref, type Ref } from "vue";
import { useMockTab } from "../shared/mock/panel/use-mock-tab";
import type { PopupTab } from "./use-popup-page";

/**
 * popup 的 Mock 一行（设计说明第 2 节、稿子 popup）：这个标签页的总开关和场景下拉。只切换，不新建（第 10 节第 2 条）：
 * 没有集时写“这一页没有 Mock 集”，给“去侧边栏”。状态和侧边栏、DevTools 是同一份（shared/mock/panel/use-mock-tab.ts）。
 */
export function useMockSwitch(tab: Ref<PopupTab | null>) {
  const tabId = computed(() => (tab.value?.web ? tab.value.id : null));
  const mock = useMockTab(tabId);
  const busy = ref(false);
  const error = ref("");
  const on = computed(() => mock.state.value?.enabled ?? false);
  const loaded = computed(() => mock.view.value !== null);
  const set = computed(() => mock.currentSet.value);
  const noSet = computed(() => loaded.value && !mock.sets.value.length);
  const scene = computed(() => (set.value ? mock.state.value?.selections[set.value.id]?.scene ?? "" : ""));
  const sceneOptions = computed(() => [
    ...(set.value?.scenes ?? []).map((item) => ({ value: item.id, label: item.label })),
    ...(scene.value ? [] : [{ value: "", label: set.value?.scenes.length ? "没选场景（手动组合）" : "这个集还没有场景" }])
  ]);
  const summary = computed(() => {
    if (!tab.value?.web) return "这一页不是网页";
    if (!mock.view.value) return mock.error.value ? "Mock 状态暂不可用" : "正在读…";
    if (!mock.sets.value.length) return "这一页没有 Mock 集";
    if (!set.value) return `${mock.sets.value.length} 个集可用，还没选`;
    if (!mock.state.value?.enabled) return `${set.value.name} · 已暂停`;
    const active = mock.view.value.compiled.filter((entry) => !entry.variant.passthrough || entry.variant.patch !== undefined).length;
    return `${set.value.name}${set.value.space === null ? " · 本机" : ""} · ${active} 个接口用 Mock`;
  });

  async function run(work: () => Promise<unknown>): Promise<void> {
    if (busy.value || !loaded.value) return;
    busy.value = true;
    error.value = "";
    try {
      await work();
    } catch (failure) {
      error.value = (failure as Error).message;
      await mock.reload(); // 后台可能已经存下改动，只在应用到页面时失败。
    } finally {
      busy.value = false;
    }
  }
  const setOn = (value: boolean) => run(() => mock.change({ kind: "enabled", value }));
  const setScene = (id: string) => run(async () => {
    if (!set.value || !id) return;
    await mock.change({ kind: "scene", setId: set.value.id, id });
    if (!mock.state.value?.enabled) await mock.change({ kind: "enabled", value: true });
  });

  return { on, summary, loaded, busy, error, set, noSet, scene, sceneOptions, setOn, setScene };
}

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Ref } from "vue";
import type { MockEvent } from "../mock-events";
import { MOCK_CHANGED, mockCommand, type MockChangedMessage, type MockCommands, type MockHit, type MockMutation, type MockPageView } from "../mock-messages";
import type { MockSet } from "../mock-sync-types";

// 一个标签页的 Mock 运行状态，popup、侧边栏、DevTools 面板共用（同一份状态在三处的样子要一致）。
// 读写都走后台的 omem-mock:command；后台改了（别处切了场景、命中了接口、omem 上的集变了）会发 omem-mock:changed，
// 这里按 tabId 重读。不自己去问 omem：集的同步、缓存和离线都在后台。

/** 命令失败时界面要的东西：一句话、HTTP 状态（409 冲突、401 没登录）、冲突时 omem 上现在的那一版。 */
export interface MockFailure {
  error: string;
  status?: number;
  current?: MockSet;
}

export class MockCommandError extends Error {
  status?: number;
  current?: MockSet;
  constructor(failure: MockFailure) {
    super(failure.error);
    this.status = failure.status;
    this.current = failure.current;
  }
}

/** 调一次后台的命令；失败抛 MockCommandError（带 status、current）。后台没起来（扩展刚更新）也当成失败。 */
export async function runMockCommand<K extends keyof MockCommands>(tabId: number, op: K, args: MockCommands[K]["args"]): Promise<MockCommands[K]["value"]> {
  const reply = await mockCommand(tabId, op, args).catch((error: unknown) => ({ ok: false as const, error: String((error as Error)?.message ?? error) }));
  if (!reply) throw new MockCommandError({ error: "扩展的后台没有响应，稍后再试" });
  if (!reply.ok) throw new MockCommandError(reply);
  return reply.value;
}

/** “请先授权访问此站点”一类的失败：界面据此给「授权这个站点」按钮。 */
export function needsSiteGrant(error: string): boolean {
  return /授权/.test(error);
}

export function useMockTab(tabId: Ref<number | null>, options: { hits?: boolean; onEvent?: (event: MockEvent) => void } = {}) {
  const view = shallowRef<MockPageView | null>(null);
  const hits = shallowRef<MockHit[]>([]);
  /** 读状态失败的原因（不是网页、后台没响应……）；读成功就清掉 */
  const error = ref("");
  const loading = ref(false);
  const loaded = ref(false);
  let seq = 0;
  let timer = 0;

  const state = computed(() => view.value?.state ?? null);
  const sets = computed(() => view.value?.sets ?? []);
  /** 选中的集（多个时取最后选的，复现链接可能带着几个） */
  const currentSetId = computed(() => state.value?.setIds.at(-1) ?? null);
  const currentSet = computed(() => sets.value.find((set) => set.id === currentSetId.value) ?? null);
  const active = computed(() => !!state.value?.enabled && !!state.value.setIds.length);

  async function reload(): Promise<void> {
    const id = tabId.value;
    const my = ++seq;
    if (id === null) {
      view.value = null;
      hits.value = [];
      loaded.value = true;
      return;
    }
    loading.value = true;
    try {
      const next = await runMockCommand(id, "state", {});
      const nextHits = options.hits ? await runMockCommand(id, "hits", {}).catch(() => [] as MockHit[]) : [];
      if (my !== seq) return;
      view.value = next;
      hits.value = nextHits;
      error.value = "";
    } catch (failure) {
      if (my !== seq) return;
      view.value = null;
      error.value = (failure as Error).message;
    } finally {
      if (my === seq) {
        loading.value = false;
        loaded.value = true;
      }
    }
  }

  /** 改运行状态（开关、场景、维度……）。成功后直接用回来的状态，不再读一次。 */
  async function change(mutation: MockMutation): Promise<MockPageView> {
    const id = tabId.value;
    if (id === null) throw new MockCommandError({ error: "先切到一个网页" });
    const next = await runMockCommand(id, "change", { mutation });
    if (tabId.value === id) view.value = next;
    return next;
  }

  /** 其他命令：调用方处理返回值；会改状态的（try、endTrial）顺手更新 view。 */
  async function command<K extends keyof MockCommands>(op: K, args: MockCommands[K]["args"]): Promise<MockCommands[K]["value"]> {
    const id = tabId.value;
    if (id === null) throw new MockCommandError({ error: "先切到一个网页" });
    const value = await runMockCommand(id, op, args);
    if ((op === "try" || op === "endTrial") && tabId.value === id) view.value = value as MockPageView;
    return value;
  }

  // 后台一阵子里可能发好几条变化（命中、流程推进、同步完成）：合并到 150 毫秒后读一次。
  const onMessage = (message: MockChangedMessage) => {
    if (message?.type !== MOCK_CHANGED || message.tabId !== tabId.value) return;
    if (message.event) options.onEvent?.(message.event);
    clearTimeout(timer);
    timer = window.setTimeout(() => void reload(), 150);
  };
  watch(tabId, () => {
    loaded.value = false;
    void reload();
  }, { immediate: true });
  onMounted(() => chrome.runtime.onMessage.addListener(onMessage));
  onBeforeUnmount(() => {
    clearTimeout(timer);
    chrome.runtime.onMessage.removeListener(onMessage);
  });

  return { view, hits, error, loading, loaded, state, sets, currentSetId, currentSet, active, reload, change, command };
}

export type MockTabContext = ReturnType<typeof useMockTab>;

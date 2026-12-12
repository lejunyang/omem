import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from "vue";
import type { TabTidyBroadcast, TabTidyMessage, TabTidyReply, TabTidyResponses } from "../../shared/tabs/tab-tidy-messages";
import type { ClosedTab, TabApplyProgress, TabApplyResult, TabPlan, TabProposal, TabRule, TabSettings, TabSnapshot, TabStash } from "../../shared/tabs/tab-tidy";
import { DEFAULT_TAB_SETTINGS } from "../../shared/tabs/tab-tidy";
import { buildSelection, defaultChecked, failureText, guardedIds, planNeedsGroups, type PlanSource, WARNING_TEXT } from "./tabs-view";

// 侧边栏「标签页」页的数据和动作。后台是 background/tabs/tab-tidy-service.ts，消息和返回类型在 shared/tabs/tab-tidy-messages.ts。
// - 打开侧边栏就读一次 proposal:get（导航角标要知道有没有待处理的方案）；页面第一次看得见时才取清单和两个列表（onVisible），
//   清单只在打开时和点「刷新」时取，不轮询。
// - 页面上能动标签页的只有 apply、undo 和本人点的打开 / 删除；规则、发问、读清单都只读。
// - 后台广播 omem-tabs:changed（方案、收起、关掉、设置、自动收起、结果有变）和 omem-tabs:progress（应用进度），这里按 what 重读对应的那一份。

type Ok<T extends TabTidyMessage["type"]> = { ok: true } & TabTidyResponses[T];

/** 后台回 ok:false 时带原因码的错误：界面按原因码换成大白话（tabs-view.ts 的 failureText） */
export class TabsError extends Error {
  constructor(public reason: string, message: string) {
    super(message);
  }
}

export async function tabsAsk<T extends TabTidyMessage["type"]>(message: Extract<TabTidyMessage, { type: T }>): Promise<Ok<T>> {
  const reply = (await chrome.runtime.sendMessage(message).catch((error: unknown) => ({ ok: false, reason: "failed", error: (error as Error).message }))) as TabTidyReply<T> | undefined;
  if (!reply) throw new TabsError("failed", "扩展后台没有回答，稍后再试。");
  if (!reply.ok) throw new TabsError(reply.reason, reply.error);
  return reply as Ok<T>;
}

/** 正在看的一份方案和本人在上面做的改动（勾选、组名、收起名）。plan 保持原样发回后台，改动走 selection。 */
export interface PlanDraft {
  source: PlanSource;
  plan: TabPlan;
  snapshot: TabSnapshot | null;
  snapshotAt: number;
  checked: Set<number>;
  guarded: Set<number>;
  titles: Record<number, string>;
  names: Record<number, string>;
}

/** 一次应用的结果：留着这次的方案和清单，跳过的行才写得出标题 */
export interface ApplyOutcome {
  result: TabApplyResult;
  snapshot: TabSnapshot | null;
  /** 点应用时本人没给「标签页分组」权限 */
  declinedGroups: boolean;
  notes: string[];
}

export function useTabs() {
  const snapshot = shallowRef<TabSnapshot | null>(null);
  const snapshotLoading = ref(false);
  const snapshotError = ref("");
  const settings = ref<TabSettings>({ ...DEFAULT_TAB_SETTINGS });
  const pendingCount = ref<0 | 1>(0);
  const proposal = shallowRef<TabProposal | null>(null);
  const draft = ref<PlanDraft | null>(null);
  /** 本人在看本地规则的方案时又来了一份助手的方案：不替换正在看的，先提示一句 */
  const incoming = shallowRef<TabProposal | null>(null);
  const ruleBusy = ref<TabRule | null>(null);
  const asking = ref<{ since: number } | null>(null);
  const askError = ref("");
  const planError = ref("");
  const progress = ref<TabApplyProgress | null>(null);
  const applying = ref(false);
  const outcome = shallowRef<ApplyOutcome | null>(null);
  /** 后台记着的最近一次应用（只有数量和原因）：关掉侧边栏再打开时还能撤销 */
  const lastApply = shallowRef<TabApplyResult | null>(null);
  const undoBusy = ref(false);
  const undoText = ref("");
  const auto = shallowRef<{ at: number; count: number } | null>(null);
  const stash = ref<TabStash[]>([]);
  const closed = ref<ClosedTab[]>([]);
  const listsLoaded = ref(false);
  const listError = ref("");
  const tabGroupsGranted = ref(true);
  const now = ref(Date.now());
  const busy = reactive<Record<string, boolean>>({});
  let visibleOnce = false;
  let snapshotSeq = 0;

  const hasPlan = computed(() => !!draft.value);

  /** 一份方案变成可编辑的草稿：默认勾上方案里的，固定、出声、当前的不勾 */
  function toDraft(source: PlanSource, plan: TabPlan, snap: TabSnapshot | null, snapshotAt: number): PlanDraft {
    return { source, plan, snapshot: snap, snapshotAt, checked: defaultChecked(plan, snap), guarded: guardedIds(plan, snap), titles: {}, names: {} };
  }

  function showProposal(next: TabProposal, snap: TabSnapshot | null): void {
    draft.value = toDraft({ kind: next.from === "ask" ? "ask" : "assistant", proposalId: next.id }, next.plan, snap, next.snapshotAt);
    incoming.value = null;
    outcome.value = null;
    planError.value = "";
  }

  /** 读待处理的方案、最近一次应用、自动收起。没在看方案、或在看的是旧的助手方案时，把新方案摆出来。 */
  async function loadProposal(): Promise<void> {
    const state = await tabsAsk({ type: "omem-tabs:proposal:get" }).catch(() => null);
    if (!state) return;
    pendingCount.value = state.pendingCount;
    lastApply.value = state.lastApply;
    auto.value = state.auto;
    proposal.value = state.proposal;
    const current = draft.value;
    const next = state.proposal;
    if (applying.value) return;
    if (!next) {
      // 方案被处理掉了（别处应用、不用了、被新的替换又撤掉）：正在看的那份是它就收起来
      if (current && current.source.kind !== "rule") draft.value = null;
      incoming.value = null;
      return;
    }
    const currentId = current && current.source.kind !== "rule" ? current.source.proposalId : null;
    if (currentId === next.id) return;
    if (!current || current.source.kind !== "rule") showProposal(next, state.snapshot ?? null);
    else incoming.value = next;
  }

  /** 取一份新清单（快捷按钮上的数从它算）；只在页面第一次看得见和点刷新时调 */
  async function refreshSnapshot(): Promise<void> {
    const my = ++snapshotSeq;
    snapshotLoading.value = true;
    snapshotError.value = "";
    try {
      const reply = await tabsAsk({ type: "omem-tabs:snapshot" });
      if (my === snapshotSeq) snapshot.value = reply.snapshot;
    } catch (error) {
      if (my === snapshotSeq) snapshotError.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      if (my === snapshotSeq) snapshotLoading.value = false;
    }
  }

  async function loadSettings(): Promise<void> {
    const reply = await tabsAsk({ type: "omem-tabs:settings:get" }).catch(() => null);
    if (reply) settings.value = reply.settings;
  }

  async function loadLists(): Promise<void> {
    try {
      const [stashReply, closedReply] = await Promise.all([tabsAsk({ type: "omem-tabs:stash:list" }), tabsAsk({ type: "omem-tabs:closed:list" })]);
      stash.value = stashReply.stash;
      closed.value = closedReply.closed;
      listError.value = "";
    } catch (error) {
      listError.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      listsLoaded.value = true;
    }
  }

  async function loadPermission(): Promise<void> {
    const reply = await tabsAsk({ type: "omem-tabs:permission:state" }).catch(() => null);
    if (reply) tabGroupsGranted.value = reply.tabGroups;
  }

  /** 页面第一次看得见：取清单、设置、两个列表。常驻页一打开侧边栏就挂上了，没看过这一页就不去点后台。 */
  function onVisible(): void {
    now.value = Date.now();
    if (visibleOnce) return;
    visibleOnce = true;
    void loadSettings();
    void refreshSnapshot();
    void loadLists();
  }

  /** 本地规则：后台取新清单、按规则出方案，不动标签页 */
  async function runRule(rule: TabRule): Promise<void> {
    if (ruleBusy.value || applying.value) return;
    ruleBusy.value = rule;
    planError.value = "";
    try {
      const reply = await tabsAsk({ type: "omem-tabs:rule", rule });
      snapshot.value = reply.snapshot;
      draft.value = toDraft({ kind: "rule", rule }, reply.plan, reply.snapshot, reply.snapshot.takenAt);
      outcome.value = null;
    } catch (error) {
      planError.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      ruleBusy.value = null;
    }
  }

  /** 让助手整理：等 omem 出方案（最长两分钟），中途可取消 */
  async function ask(instruction: string): Promise<void> {
    if (asking.value) return;
    asking.value = { since: Date.now() };
    askError.value = "";
    try {
      const text = instruction.trim();
      const reply = await tabsAsk({ type: "omem-tabs:ask", ...(text ? { instruction: text.slice(0, 2000) } : {}) });
      snapshot.value = reply.snapshot;
      const current = draft.value;
      // 广播可能先到、已经摆出来了：同一份不重摆，免得丢掉本人刚勾的
      if (!(current && current.source.kind === "ask" && current.source.proposalId === reply.proposal.id)) showProposal(reply.proposal, reply.snapshot);
      pendingCount.value = 1;
    } catch (error) {
      const reason = (error as TabsError).reason;
      askError.value = reason === "cancelled" ? "" : failureText(reason, (error as Error).message);
    } finally {
      asking.value = null;
    }
  }

  async function cancelAsk(): Promise<void> {
    await tabsAsk({ type: "omem-tabs:ask:cancel" }).catch(() => null);
  }

  /** 改勾选：保护项被本人勾上就算“亲自勾的”，selection 里放进 explicitTabIds */
  function toggle(tabId: number, on: boolean): void {
    const current = draft.value;
    if (!current) return;
    const next = new Set(current.checked);
    if (on) next.add(tabId);
    else next.delete(tabId);
    current.checked = next;
  }

  /** 一块（一个分组、一组收起、全部关掉）全勾或全不勾；保护项不跟着全勾，要本人一个个勾 */
  function toggleMany(tabIds: number[], on: boolean): void {
    const current = draft.value;
    if (!current) return;
    const next = new Set(current.checked);
    for (const id of tabIds) {
      if (on && current.guarded.has(id)) continue;
      if (on) next.add(id);
      else next.delete(id);
    }
    current.checked = next;
  }

  /**
   * 应用：从「应用」的点击里直接调。勾中的里有分组、又没有「标签页分组」权限时，先在这次点击里问一次
   * （chrome.permissions.request 要用户手势，所以它必须是这里第一个 await）；不给也照样应用，分组没有名字和颜色。
   */
  async function apply(): Promise<void> {
    const current = draft.value;
    if (!current || applying.value) return;
    let declinedGroups = false;
    if (planNeedsGroups(current.plan, current.checked) && !tabGroupsGranted.value) {
      const granted = await chrome.permissions.request({ permissions: ["tabGroups"] }).catch(() => false);
      tabGroupsGranted.value = granted;
      declinedGroups = !granted;
    }
    applying.value = true;
    progress.value = null;
    planError.value = "";
    try {
      const selection = buildSelection(current.plan, current.checked, current.guarded, current.titles, current.names);
      const proposalId = current.source.kind === "rule" ? undefined : current.source.proposalId;
      const reply = await tabsAsk({ type: "omem-tabs:apply", plan: current.plan, snapshotAt: current.snapshotAt, selection, ...(proposalId ? { proposalId } : {}) });
      const notes = (reply.result.warnings ?? []).filter((warning) => !(declinedGroups && warning === "tab_groups_permission_required")).map((warning) => WARNING_TEXT[warning]);
      outcome.value = { result: reply.result, snapshot: current.snapshot, declinedGroups, notes };
      lastApply.value = reply.result;
      draft.value = null;
      undoText.value = "";
      // 应用以后标签页变了：快捷按钮上的数跟着刷新（只在应用后取一次，不轮询）
      void refreshSnapshot();
    } catch (error) {
      planError.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      applying.value = false;
      progress.value = null;
    }
  }

  /** 不用了：助手的方案告诉后台（助手那边收到 dismissed），本地规则的方案直接收起 */
  async function dismiss(): Promise<void> {
    const current = draft.value;
    if (!current) return;
    planError.value = "";
    if (current.source.kind !== "rule") {
      try {
        await tabsAsk({ type: "omem-tabs:proposal:dismiss", id: current.source.proposalId });
      } catch (error) {
        // 方案已经换了：别处处理掉了，按新状态重读
        if ((error as TabsError).reason !== "proposal_changed") {
          planError.value = failureText((error as TabsError).reason, (error as Error).message);
          return;
        }
      }
      pendingCount.value = 0;
    }
    draft.value = null;
    void loadProposal();
  }

  /** 把提示里的新方案摆出来（替换正在看的本地规则方案） */
  function takeIncoming(): void {
    // 清掉正在看的本地方案再重读：proposal:get 连这份方案用的清单一起给，行上才有标题
    draft.value = null;
    incoming.value = null;
    void loadProposal();
  }

  async function undo(): Promise<void> {
    if (undoBusy.value) return;
    undoBusy.value = true;
    try {
      const reply = await tabsAsk({ type: "omem-tabs:undo" });
      undoText.value = reply.opened ? `打开回来 ${reply.opened} 个${reply.groupMetadata === false ? "（分组没有名字和颜色）" : ""}` : "没有能恢复的了：收起的已经打开或删掉了。";
      lastApply.value = null;
      void refreshSnapshot();
    } catch (error) {
      undoText.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      undoBusy.value = false;
    }
  }

  /** 同一项同时只跑一个动作；失败写进 listError */
  async function run(key: string, action: () => Promise<void>): Promise<void> {
    if (busy[key]) return;
    busy[key] = true;
    listError.value = "";
    try {
      await action();
    } catch (error) {
      listError.value = failureText((error as TabsError).reason, (error as Error).message);
    } finally {
      busy[key] = false;
    }
  }

  const openStash = (id: string, options: { tabIndex?: number; newWindow?: boolean; keep?: boolean } = {}) =>
    run(`stash:${id}`, async () => {
      stash.value = (await tabsAsk({ type: "omem-tabs:stash:open", id, ...options })).stash;
    });
  const removeStash = (id: string, tabIndex?: number) =>
    run(`stash:${id}`, async () => {
      stash.value = (await tabsAsk({ type: "omem-tabs:stash:remove", id, ...(tabIndex === undefined ? {} : { tabIndex }) })).stash;
    });
  const renameStash = (id: string, name: string) =>
    run(`stash:${id}`, async () => {
      stash.value = (await tabsAsk({ type: "omem-tabs:stash:rename", id, name })).stash;
    });
  const openClosed = (id: string) =>
    run(`closed:${id}`, async () => {
      closed.value = (await tabsAsk({ type: "omem-tabs:closed:open", id })).closed;
    });
  const clearClosed = () =>
    run("closed", async () => {
      closed.value = (await tabsAsk({ type: "omem-tabs:closed:clear" })).closed;
    });

  const onMessage = (raw: unknown) => {
    const message = raw as TabTidyBroadcast | undefined;
    if (message?.type === "omem-tabs:progress") {
      if (applying.value) progress.value = message.progress;
      return;
    }
    if (message?.type !== "omem-tabs:changed") return;
    pendingCount.value = message.pendingCount;
    if (message.what === "proposal" || message.what === "result") void loadProposal();
    else if (message.what === "auto") void loadProposal();
    if ((message.what === "stash" || message.what === "closed" || message.what === "auto") && visibleOnce) void loadLists();
    if (message.what === "settings" && visibleOnce) void loadSettings();
  };
  const onPermission = () => void loadPermission();
  let clock = 0;

  onMounted(() => {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.permissions.onAdded?.addListener(onPermission);
    chrome.permissions.onRemoved?.addListener(onPermission);
    void loadProposal();
    void loadPermission();
    // “多久以前收起的”这类相对时间每分钟走一下
    clock = window.setInterval(() => (now.value = Date.now()), 60_000);
  });
  onBeforeUnmount(() => {
    window.clearInterval(clock);
    chrome.runtime.onMessage.removeListener(onMessage);
    // @types/chrome 的权限事件没写 removeListener，运行时有（同 use-diagnostic.ts）
    (chrome.permissions.onAdded as unknown as chrome.events.Event<() => void> | undefined)?.removeListener(onPermission);
    (chrome.permissions.onRemoved as unknown as chrome.events.Event<() => void> | undefined)?.removeListener(onPermission);
  });

  return {
    snapshot,
    snapshotLoading,
    snapshotError,
    settings,
    pendingCount,
    proposal,
    draft,
    incoming,
    hasPlan,
    ruleBusy,
    asking,
    askError,
    planError,
    progress,
    applying,
    outcome,
    lastApply,
    undoBusy,
    undoText,
    auto,
    stash,
    closed,
    listsLoaded,
    listError,
    tabGroupsGranted,
    now,
    busy,
    onVisible,
    refreshSnapshot,
    runRule,
    ask,
    cancelAsk,
    toggle,
    toggleMany,
    apply,
    dismiss,
    takeIncoming,
    undo,
    openStash,
    removeStash,
    renameStash,
    openClosed,
    clearClosed,
    clearOutcome: () => {
      outcome.value = null;
      undoText.value = "";
    }
  };
}

export type TabsContext = ReturnType<typeof useTabs>;

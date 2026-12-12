import { createTabTidyStore } from "../../shared/tabs/tab-tidy-store.ts";
import { tabPlanSchema, tabPlanProblems, tabRules, TAB_STASH_KEY, TAB_CLOSED_KEY, TAB_PROPOSAL_KEY, TAB_AUTO_KEY, TAB_SETTINGS_KEY,
  type TabPlan, type TabProposal, type TabApplyResult, type TabSnapshot } from "../../shared/tabs/tab-tidy.ts";
import { tabTidyMessageSchema, type TabTidyMessage, type TabTidyReply, type TabTidyBroadcast } from "../../shared/tabs/tab-tidy-messages.ts";
import { applyTabPlan, undoTabApply, loadTabLastApply } from "./tab-tidy-apply.ts";
import { createTabTidyLibrary, TabTidyError } from "./tab-tidy-library.ts";
import { autoTabPlan, buildAutoTabSnapshot, createTabTidyAuto, loadTabAutoState } from "./tab-tidy-auto.ts";
import { takeTabSnapshot, type TabSnapshotRecord } from "./tab-tidy-snapshot.ts";
import { askTabPlan, tabTidyConnection } from "./tab-tidy-assistant.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";
import { setStorageItems } from "../../shared/extension-storage.ts";
import { TAB_LAST_APPLY_KEY } from "../../shared/tabs/tab-tidy.ts";
import { BRIDGE_PORT } from "../../shared/bridge/bridge-messages.ts";
import { loadCdpMode } from "../../shared/network/cdp-mode.ts";
import { ActuatorError } from "../../shared/actuator/actuator.ts";
import type { BrowserResult, BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { TaskControl } from "../bridge/bridge-client.ts";

const decision = (value: "dismissed" | "pending"): TabApplyResult => ({ grouped: 0, closed: 0, stashed: 0, skipped: [], decision: value });
/** 一个模块拥有清单、方案和应用；UI 与通道都通过它，通道只能读或提方案。 */
export function createTabTidyService() {
  const store = createTabTidyStore(chrome.storage.local, chrome.storage.session);
  const library = createTabTidyLibrary(store, chrome.storage.session); const queue = createTabOperationQueue();
  const serial = <T>(work: () => Promise<T>) => queue(-1, work);
  const waiters = new Map<string, (result: TabApplyResult) => void>();
  const panels = new Map<chrome.runtime.Port, number>();
  let asking: AbortController | undefined; let snapshotClock = 0;
  function broadcast(message: TabTidyBroadcast) { void chrome.runtime.sendMessage(message).catch(() => undefined); }
  async function changed(what: Extract<TabTidyBroadcast, { type: "omem-tabs:changed" }>["what"]) {
    broadcast({ type: "omem-tabs:changed", what, pendingCount: await store.proposal() ? 1 : 0 });
  }
  async function rememberSnapshot(record: TabSnapshotRecord): Promise<TabSnapshotRecord> {
    record.snapshot.takenAt = snapshotClock = Math.max(snapshotClock + 1, record.snapshot.takenAt);
    await store.saveSnapshot(record); return record;
  }
  async function snapshot(assistant = false): Promise<TabSnapshotRecord> {
    const record = await takeTabSnapshot(await store.settings());
    if (assistant) record.assistant = true;
    return rememberSnapshot(record);
  }
  async function findSnapshot(at?: number): Promise<TabSnapshotRecord> {
    const records = await store.snapshots(); const record = at === undefined ? records.at(-1) : records.find(r => r.snapshot.takenAt === at);
    if (!record) throw new TabTidyError("stale_snapshot", "这份清单已经失效，请重新取清单"); return record;
  }
  function validate(plan: unknown, record: TabSnapshotRecord): TabPlan {
    const parsed = tabPlanSchema.safeParse(plan);
    if (!parsed.success) throw new TabTidyError("invalid_plan", "方案的格式不正确");
    const problems = tabPlanProblems(parsed.data, record.snapshot);
    if (problems.length) throw new TabTidyError("invalid_plan", problems.join("；")); return parsed.data;
  }
  async function notifyProposal() {
    // 助手没有用户手势；已开的侧边栏只换页，没开时只加角标。
    for (const windowId of new Set(panels.values())) await chrome.runtime.sendMessage({ type: "omem-side:open", view: "tabs", windowId, onlyIfOpen: true }).catch(() => undefined);
    if (!panels.size && !await chrome.action.getBadgeText({})) await chrome.action.setBadgeText({ text: "1" });
  }
  async function replaceProposal(proposal: TabProposal | null) {
    const old = await store.proposal();
    await store.saveProposal(proposal);
    if (old && old.id !== proposal?.id) waiters.get(old.id)?.(decision("dismissed"));
    if (proposal) await notifyProposal();
    else {
      // 不清掉录制等其他模块写的角标。
      if (await chrome.action.getBadgeText({}) === "1") await chrome.action.setBadgeText({ text: "" });
    }
    await changed("proposal");
  }
  async function proposalState() {
    const proposal = await store.proposal();
    const record = proposal ? (await store.snapshots()).find(r => r.snapshot.takenAt === proposal.snapshotAt) : undefined;
    return { proposal, ...(record ? { snapshot: record.snapshot } : {}), pendingCount: (proposal ? 1 : 0) as 0 | 1,
      lastApply: (await loadTabLastApply(chrome.storage.session, await store.stash()))?.result ?? null, auto: await loadTabAutoState() };
  }
  async function apply(input: Extract<TabTidyMessage, { type: "omem-tabs:apply" }>) {
    const record = await findSnapshot(input.snapshotAt); validate(input.plan, record);
    const proposal = await store.proposal();
    if (input.proposalId && (proposal?.id !== input.proposalId || proposal.snapshotAt !== input.snapshotAt)) throw new TabTidyError("proposal_changed", "方案已经换了，请先看新方案");
    const result = await applyTabPlan(input, record, store, chrome.storage.session, progress => broadcast({ type: "omem-tabs:progress", progress }), input.proposalId ? "plan" : "manual");
    if (input.proposalId && proposal) {
      if (JSON.stringify(input.plan) !== JSON.stringify(proposal.plan)) {
        result.decision = "edited";
        const last = await loadTabLastApply(chrome.storage.session, await store.stash());
        if (last) await setStorageItems(chrome.storage.session, { [TAB_LAST_APPLY_KEY]: { ...last, result } });
      }
      waiters.get(proposal.id)?.(result); await replaceProposal(null);
    }
    await changed("result"); await changed("stash"); await changed("closed"); return { result };
  }
  async function ask(instruction?: string) {
    asking?.abort(); const abort = asking = new AbortController();
    try {
      const record = await serial(() => snapshot()); const connection = await tabTidyConnection();
      const plan = await askTabPlan(record.snapshot, instruction, connection, abort.signal);
      if ((await tabTidyConnection())?.owner !== connection?.owner) throw new TabTidyError("cancelled", "连接已切换，整理已取消");
      abort.signal.throwIfAborted();
      // 网络阶段结束后不再报告“已取消”；session 提交排在同一队列里，最终交回这一份方案。
      if (asking === abort) asking = undefined;
      const proposal: TabProposal = { id: crypto.randomUUID(), plan, snapshotAt: record.snapshot.takenAt, from: "ask" };
      await serial(async () => { abort.signal.throwIfAborted(); await store.saveSnapshot(record); await replaceProposal(proposal); });
      return { proposal, snapshot: record.snapshot };
    } catch (error) {
      if (abort.signal.aborted) throw new TabTidyError("cancelled", "已取消整理");
      throw error;
    } finally { if (asking === abort) asking = undefined; }
  }
  /** 安装的消息监听只接收扩展页面；这个入口同时供单元测试调用。 */
  async function message(raw: unknown): Promise<TabTidyReply> {
    const parsed = tabTidyMessageSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, reason: "invalid_message", error: "整理标签页的消息参数不正确" };
    const input = parsed.data;
    try {
      if (input.type === "omem-tabs:ask") return { ok: true, ...await ask(input.instruction) };
      if (input.type === "omem-tabs:ask:cancel") { const cancelled = Boolean(asking); asking?.abort(); return { ok: true, cancelled }; }
      return await serial(async (): Promise<TabTidyReply> => {
        switch (input.type) {
          case "omem-tabs:snapshot": return { ok: true, snapshot: (await snapshot()).snapshot };
          case "omem-tabs:rule": {
            const record = input.snapshotAt === undefined ? await snapshot() : await findSnapshot(input.snapshotAt);
            const localSnapshot = { ...record.snapshot, groupedIds: record.groupedIds };
            return { ok: true, plan: tabRules[input.rule](localSnapshot, await store.settings()), snapshot: record.snapshot };
          }
          case "omem-tabs:proposal:get": return { ok: true, ...await proposalState() };
          case "omem-tabs:proposal:dismiss": {
            if ((await store.proposal())?.id !== input.id) throw new TabTidyError("proposal_changed", "方案已经换了，请先看新方案");
            await replaceProposal(null); return { ok: true, pendingCount: 0 };
          }
          case "omem-tabs:apply": return { ok: true, ...await apply(input) };
          case "omem-tabs:undo": { const result = await undoTabApply(store, chrome.storage.session); await changed("stash"); await changed("result"); return { ok: true, ...result }; }
          case "omem-tabs:settings:get": return { ok: true, settings: await store.settings() };
          case "omem-tabs:settings:set": { const settings = { ...await store.settings(), ...input.settings }; await store.saveSettings(settings); await auto.configure(); return { ok: true, settings }; }
          case "omem-tabs:permission:state": { const tabGroups = await chrome.permissions.contains({ permissions: ["tabGroups"] }); return { ok: true, tabGroups, ...(!tabGroups ? { reason: "tab_groups_permission_required" as const } : {}) }; }
          default: {
            if (input.type.startsWith("omem-tabs:stash:")) return { ok: true, ...await library.stashCommand({ ...input, action: input.type.split(":")[2] } as Parameters<typeof library.stashCommand>[0]) };
            return { ok: true, ...await library.closedCommand({ ...input, action: input.type.split(":")[2] } as Parameters<typeof library.closedCommand>[0]) };
          }
        }
      });
    } catch (error) {
      return { ok: false, reason: error instanceof TabTidyError ? error.reason : "failed", error: (error as Error).message };
    }
  }
  /** 只有读取和登记方案；这里没有调用 apply 的路径。 */
  async function execute(task: BrowserTask, control: TaskControl): Promise<BrowserResult> {
    if (await loadCdpMode() === "on") throw new ActuatorError("cdp", "CDP 开着时助手任务拒绝执行");
    if (!(await store.settings()).allowAssistant) return { ok: true, result: { refused: "not_allowed" } };
    await control.checkpoint();
    if (task.kind === "tabs-overview") {
      const record = await serial(() => snapshot(true));
      await control.checkpoint();
      return { ok: true, result: record.snapshot as unknown as Record<string, unknown> };
    }
    const records = await store.snapshots(); const record = records.filter(r => r.assistant).at(-1);
    if (!record) throw new TabTidyError("stale_snapshot", "请助手先读取标签页清单");
    const plan = validate(task.args.plan, record);
    const proposal: TabProposal = { id: crypto.randomUUID(), plan, snapshotAt: record.snapshot.takenAt, from: "assistant", taskId: task.taskId };
    let settle!: (result: TabApplyResult) => void;
    const completed = new Promise<TabApplyResult>(resolve => { settle = resolve; });
    const timer = setTimeout(() => settle(decision("pending")), Math.max(0, Math.min(task.expiresAt - Date.now() - 5000, 115000)));
    const stop = () => settle(decision("pending")); control.signal.addEventListener("abort", stop, { once: true });
    waiters.set(proposal.id, settle);
    try {
      await serial(async () => { await control.checkpoint(); await replaceProposal(proposal); });
      await control.update({ phase: "pending", message: "等本人在标签页页处理方案" });
      const result = await completed;
      control.signal.throwIfAborted();
      return { ok: true, result: result as unknown as Record<string, unknown> };
    } finally { clearTimeout(timer); control.signal.removeEventListener("abort", stop); waiters.delete(proposal.id); }
  }
  const auto = createTabTidyAuto(store, () => serial(async () => {
    const settings = await store.settings(); if (!settings.autoStash) return null;
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
    const record = await rememberSnapshot(buildAutoTabSnapshot(windows, settings));
    const grouped = (await chrome.tabs.query({})).filter(t => t.groupId !== -1).map(t => t.id!);
    const plan = autoTabPlan(record.snapshot, settings, grouped); if (!plan.stash.length) return null;
    const result = await applyTabPlan({ plan, snapshotAt: record.snapshot.takenAt, selection: { tabIds: plan.stash.flatMap(g => g.tabIds), explicitTabIds: [] } },
      record, store, chrome.storage.session, undefined, "auto");
    await changed("stash"); return result;
  }));
  function install() {
    chrome.runtime.onMessage.addListener((raw, sender, reply) => {
      if (!tabTidyMessageSchema.options.some(s => s.shape.type.value === raw?.type)) return;
      if (!sender.url?.startsWith(chrome.runtime.getURL(""))) { reply({ ok: false, reason: "invalid_message", error: "只有扩展页面可以整理标签页" }); return; }
      void message(raw).then(reply); return true;
    });
    chrome.runtime.onConnect.addListener(port => {
      if (port.name !== BRIDGE_PORT || !port.sender?.url?.startsWith(chrome.runtime.getURL("sidepanel.html"))) return;
      port.onMessage.addListener(raw => { if (raw?.type === "omem-bridge:watch" && Number.isInteger(raw.windowId)) panels.set(port, raw.windowId); });
      port.onDisconnect.addListener(() => panels.delete(port));
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      const keys = area === "local" ? { [TAB_STASH_KEY]: "stash", [TAB_CLOSED_KEY]: "closed", [TAB_SETTINGS_KEY]: "settings", [TAB_AUTO_KEY]: "auto" }
        : { [TAB_PROPOSAL_KEY]: "proposal" };
      for (const [key, what] of Object.entries(keys)) if (key in changes) void changed(what as "stash");
    });
    auto.install();
  }
  return { install, message, execute, auto };
}

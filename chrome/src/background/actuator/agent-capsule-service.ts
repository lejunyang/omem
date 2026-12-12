import { loadAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { BRIDGE_SESSION_KEY, type BridgeState, type BridgeTaskState } from "../../shared/bridge/bridge-messages.ts";
import { stepCounter, type BridgeTaskView } from "../../shared/bridge/bridge-view.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import type { CapsuleAction, CapsuleView } from "../../inject/actuator/agent-capsule-view.ts";

// 页面顶部的“助手在操作”胶囊由谁画、画在哪（设计稿 overlay-agent，设计说明第 5 节）：
// - 只画在助手正在操作的那个标签页上（任务状态里的 tabId），任务结束（不在通道的进行中列表里）就撤；
// - 只画在名单里的站点上：登录时跳到名单外的登录页不画（那一页本人自己处理），回到名单内再画；
// - 任务状态每变一次后台都会写 omem.bridge.session（bridge-journal.ts），这里听 storage 的变化重画，不改通道的代码；
//   页面跳转后内容脚本没了，页面加载完再画一次。
// 胶囊上的「暂停」「继续」「停下」经 omem-act:capsule 回到这里：核对发消息的标签页就是这个任务的标签页，再转给通道。
// 页面上只给这三样，批准写请求只在侧边栏、飞书卡片上做。

export const AGENT_CAPSULE_FILE = "inject/agent-capsule.js";
export const AGENT_CAPSULE_MESSAGE = "omem-act:capsule";

interface BridgeLike {
  snapshot(): BridgeState;
  client: { control(taskId: string, action: Exclude<CapsuleAction, "open-side">): void };
}

/** 任务状态 → 胶囊上画什么；做完、失败的不画。 */
export function capsuleViewFor(task: BridgeTaskState): (CapsuleView & { taskId: string }) | null {
  const phase = task.phase === "queued" || task.phase === "running" ? "running" : task.phase === "done" || task.phase === "failed" ? null : task.phase;
  if (!phase) return null;
  const step = stepCounter(task as BridgeTaskView);
  return { taskId: task.taskId, phase, ...(step && { step }), ...(phase === "login" && task.message && { reason: task.message }),
    ...(phase === "site" && task.site && { host: task.site.host }) };
}

export function createAgentCapsuleService(bridge: BridgeLike) {
  /** 画过的标签页 → 上次画的内容（一样就不再注入） */
  const drawn = new Map<number, string>();
  let running: Promise<void> | null = null;
  let again = false;

  async function draw(tabId: number, view: (CapsuleView & { taskId: string }) | null): Promise<void> {
    if (view) await chrome.scripting.executeScript({ target: { tabId }, files: [AGENT_CAPSULE_FILE] });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (value: unknown) => (globalThis as typeof globalThis & { __omemAgentCapsule?: { set(view: unknown): void } }).__omemAgentCapsule?.set(value),
      args: [view]
    });
  }

  async function run(): Promise<void> {
    const sites = await loadAssistantSites(chrome.storage.local).catch(() => [] as string[]);
    const wanted = new Map<number, CapsuleView & { taskId: string }>();
    for (const task of bridge.snapshot().tasks) {
      const view = capsuleViewFor(task);
      // 同一个标签页上同时只有一个任务（执行器按页排队），后来的覆盖前面的
      if (view && task.tabId !== undefined) wanted.set(task.tabId, view);
    }
    for (const [tabId, view] of wanted) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!tab?.url || tab.incognito || !matchesAnyHost(sites, tab.url)) {
        wanted.delete(tabId);
        continue;
      }
      const key = JSON.stringify(view);
      if (drawn.get(tabId) === key) continue;
      try {
        await draw(tabId, view);
        drawn.set(tabId, key);
      } catch {
        // 页面正在跳转、还没加载完：等加载完再画（tabs.onUpdated）
        drawn.delete(tabId);
      }
    }
    for (const tabId of [...drawn.keys()]) {
      if (wanted.has(tabId)) continue;
      drawn.delete(tabId);
      await draw(tabId, null).catch(() => undefined);
    }
  }

  /** 合并连着的几次变化：正在画时再来的只记一次，画完再跑一遍。 */
  function schedule(): void {
    if (running) {
      again = true;
      return;
    }
    running = run().finally(() => {
      running = null;
      if (again) {
        again = false;
        schedule();
      }
    });
  }

  function onMessage(raw: unknown, sender: chrome.runtime.MessageSender, reply: (value: unknown) => void): boolean | undefined {
    const message = raw as { type?: string; taskId?: unknown; action?: unknown } | null;
    if (message?.type !== AGENT_CAPSULE_MESSAGE) return undefined;
    const action = message.action;
    const task = bridge.snapshot().tasks.find((item) => item.taskId === message.taskId);
    // 只认这个任务自己的标签页发来的（别的网页上的内容脚本不能停别处的任务），只认三种动作
    if (!task || task.tabId === undefined || sender.tab?.id !== task.tabId || !["pause", "resume", "stop"].includes(action as string)) {
      reply({ ok: false, error: "这个标签页上没有在做的任务" });
      return undefined;
    }
    try {
      bridge.client.control(task.taskId, action as Exclude<CapsuleAction, "open-side">);
      reply({ ok: true });
    } catch (error) {
      reply({ ok: false, error: (error as Error).message });
    }
    return undefined;
  }

  /** 同步注册监听（service worker 被唤醒时事件要能马上到）。 */
  function install(): void {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "session" && BRIDGE_SESSION_KEY in changes) schedule();
    });
    chrome.tabs.onUpdated.addListener((tabId, info) => {
      if (info.status !== "complete" || !drawn.has(tabId)) return;
      drawn.delete(tabId);
      schedule();
    });
    chrome.tabs.onRemoved.addListener((tabId) => drawn.delete(tabId));
    chrome.runtime.onMessage.addListener(onMessage);
  }

  return { install, schedule, run };
}

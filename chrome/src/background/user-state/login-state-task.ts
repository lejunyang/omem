import { BRIDGE_PATH, type BridgeJudgment, type BridgePending, type BrowserResult, type BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import { redactUrl } from "../../shared/recording/recording.ts";
import { loadAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import type { createBridgeService } from "../bridge/bridge-service.ts";
import type { TaskControl } from "../bridge/bridge-client.ts";
import { awaitBridgeJudgment } from "../bridge/bridge-judgment.ts";
import { actuatorDelay } from "../actuator/actuator-service.ts";
import { executeUserStateTask } from "./user-state-service.ts";
import { loginOperationUrl, type LoginAction } from "../../../../src/adapters/remote/bridge/browser-login-contract.ts";

type Bridge = ReturnType<typeof createBridgeService>;

/**
 * 通道里的登录态任务。看是只读；存、切、停用算一次写操作，先问 omem（在场放行、
 * 不在场要批准、规则可以拒绝，和页面写请求同一个判定入口）。设定已经在 omem 那边
 * 让本人确认过，这里只保存。
 *
 * 交给 omem 的只有动作、档案名和站点，没有 Cookie 和存储的值。
 */
export async function executeLoginStateTask(task: BrowserTask, control: TaskControl, bridge: Bridge): Promise<BrowserResult> {
  const action = String(task.args.action ?? "");
  if (task.tabId === undefined || !Number.isInteger(task.tabId)) throw new Error("登录态任务没有指定标签页");
  const tab = await chrome.tabs.get(task.tabId).catch(() => undefined);
  if (!tab?.url) throw new Error("标签页已关闭");
  // 保存设定不落在这个页面上，只要求标签页还在名单里；存和切要求还是任务指定的站点。
  if (action !== "configure" && task.args.origin !== new URL(tab.url).origin) throw new Error("标签页已不在任务指定的站点");
  const sites = await loadAssistantSites(chrome.storage.local);
  if (!matchesAnyHost(sites, tab.url)) throw new Error("站点不在允许助手使用的名单里");
  if (action !== "inspect" && action !== "configure") await judgeLoginState(task, control, bridge, tab.url, tab.title, action as LoginAction);
  const result = await executeUserStateTask(task.args, task.tabId);
  return { ok: true, result: result as Record<string, unknown> };
}

/** 和页面写请求同一套：判定、写一条记录、等批准、批准后按原摘要重判。 */
async function judgeLoginState(task: BrowserTask, control: TaskControl, bridge: Bridge, url: string, title: string | undefined, action: LoginAction): Promise<void> {
  const c = bridge.client.config();
  if (!c) throw new Error("问不到 omem，登录态没有切换");
  const host = new URL(url).host;
  await awaitBridgeJudgment({
    browserId: c.identity.id, taskId: task.taskId, runId: task.runId,
    method: "POST", url: loginOperationUrl(task.args.origin as string, action),
    body: JSON.stringify(loginStateSummary(action, task.args)), page: { url: redactUrl(url), ...(title && { title: title.slice(0, 500) }) },
  }, task.expiresAt, {
    judge: value => c.request<BridgeJudgment>(BRIDGE_PATH + "/judge", { body: value, signal: control.signal,
      timeoutMs: Math.max(1, Math.min(7000, task.expiresAt - Date.now())) }),
    async pending() {
      await bridge.refreshPending();
      return (await c.request<{ pending: BridgePending[] }>(BRIDGE_PATH + "/pending?browser=" + encodeURIComponent(c.identity.id),
        { timeoutMs: 7000, signal: control.signal })).pending;
    },
    presence: async () => (await bridge.presence(task.tabId)).present,
    async checkpoint() {
      await control.checkpoint();
      if (bridge.client.config() !== c) throw new Error("连接已切换，登录态没有切换");
    },
    wait: () => actuatorDelay(400, control.signal), now: Date.now,
    async record(result) {
      await bridge.journal.record({ at: Date.now(), kind: "judgment", taskId: task.taskId, runId: task.runId,
        description: `POST ${host}/login-state/${action}`, outcome: result.decision, reason: result.reason, rule: result.rule });
      bridge.broadcast();
    },
    async pendingState() {
      await control.update({ phase: "pending", message: "等本人批准切换登录态" });
      await bridge.refreshPending();
    },
  });
  if (control.state.phase === "pending") await control.update({ phase: "running", message: undefined });
}

const text = (value: unknown, max = 200) => typeof value === "string" ? value.slice(0, max) : "";

/** 待批卡片和「操作」页上的摘要：只有动作、档案、站点，没有值。 */
export function loginStateSummary(action: string, args: Record<string, unknown>): Record<string, string> {
  return {
    "动作": action === "capture" ? "把现在的登录存成一份" : action === "apply" ? "切到登录态档案" : "停用登录态档案",
    "档案": text(args.name) || text(args.profileId) || "当前在用的",
    "站点": text(args.origin, 400),
  };
}

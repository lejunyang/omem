import type { ActuatorStep, BridgePending, BrowserResult, BrowserTask, ReplayScene, StepResult } from "./bridge-protocol.ts";

export const BRIDGE_IDENTITY_KEY = "omem.bridge.identity";
export const BRIDGE_SESSION_KEY = "omem.bridge.session";
export const BRIDGE_PORT = "omem-bridge:side";
export const BRIDGE_CHANGED = "omem-bridge:changed";
export interface BridgePresence { present: boolean; idleActive: boolean; foreground: boolean; sidepanelOpen: boolean }
export interface BridgeIdentity { id: string; name: string }
export interface BridgeTaskState {
  taskId: string; runId: string; kind: BrowserTask["kind"]; tabId?: number;
  phase: "queued" | "running" | "paused" | "login" | "pending" | "site" | "done" | "failed";
  /** phase 为 site 时：要去的名单外站点（host 是要加进名单的主机模式，url 已遮盖），等本人在侧边栏允许或拒绝。 */
  site?: { host: string; url: string };
  steps: ActuatorStep[]; index: number; results: StepResult[]; message?: string;
  /** skill 只取宿主任务；index 仍是本次 steps 的下标，完整技能步号为 startStep + index。 */
  /** 宿主给的任务标题（登录态这类任务直接显示它）；没有时按 kind 写一句。 */
  title?: string; runTitle?: string; initiator?: BrowserTask["initiator"]; finishedAt?: number;
  candidates?: { role?: string; name?: string; text?: string; css?: string; locator?: { role?: string; name?: string; text?: string; css?: string }; description?: string }[];
  skill?: string; startStep?: number; totalSteps?: number; actionDone?: boolean; scene?: ReplayScene;
}
export interface BridgeRecord {
  at: number; kind: "task" | "judgment"; taskId?: string; runId?: string;
  description: string; outcome: string;
  reason?: string; rule?: string;
  taskKind?: BrowserTask["kind"]; skill?: string; scene?: ReplayScene;
}
export interface BridgeState {
  enabled: boolean; connected: boolean; browser: BridgeIdentity; presence: BridgePresence;
  tasks: BridgeTaskState[]; pending: BridgePending[]; recent: BridgeRecord[]; error?: string;
}
/** 仅扩展页面可以发命令；内容脚本另有只交材料的消息入口。 */
export type BridgeMessage =
  | { type: "omem-bridge:state" }
  | { type: "omem-bridge:rename"; name: string }
  | { type: "omem-bridge:control"; taskId: string; action: "pause" | "resume" | "stop" }
  | { type: "omem-bridge:answer"; askId: string; approved: boolean; choice?: 0 | 1 }
  /** 名单外站点的提问：once 只对这个任务放行，always 加进管理页的名单，deny 让任务失败。 */
  | { type: "omem-bridge:site"; taskId: string; host: string; choice: "once" | "always" | "deny" }
  | { type: "omem-bridge:context"; windowId: number };
export type BridgeReply = { ok: true; state?: BridgeState; browser?: { id: string; tabId: number; url: string; title: string } } | { ok: false; error: string };
export interface BridgeSideMessage { type: "omem-bridge:watch"; windowId: number }
export interface BridgeJournalEntry {
  taskId: string; owner: string; expiresAt: number; state: BridgeTaskState;
  /** 先记领取再执行，worker 回收后只交失败或重传结果，不重放有副作用的步骤。 */
  delivery: "running" | "outbox" | "sent"; result?: BrowserResult;
  /** 恢复后的现场在重新连接原宿主时补读，不用旧页面文字冒充当前现场。 */
  recoverScene?: boolean;
}

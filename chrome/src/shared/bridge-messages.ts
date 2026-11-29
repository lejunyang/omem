import type { ActuatorStep, BridgePending, BrowserResult, BrowserTask, StepResult } from "./bridge-protocol.ts";

export const BRIDGE_IDENTITY_KEY = "omem.bridge.identity";
export const BRIDGE_SESSION_KEY = "omem.bridge.session";
export const BRIDGE_PORT = "omem-bridge:side";
export const BRIDGE_CHANGED = "omem-bridge:changed";
export interface BridgePresence { present: boolean; idleActive: boolean; foreground: boolean; sidepanelOpen: boolean }
export interface BridgeIdentity { id: string; name: string }
export interface BridgeTaskState {
  taskId: string; runId: string; kind: BrowserTask["kind"]; tabId?: number;
  phase: "queued" | "running" | "paused" | "login" | "pending" | "done" | "failed";
  steps: ActuatorStep[]; index: number; results: StepResult[]; message?: string;
}
export interface BridgeRecord {
  at: number; kind: "task" | "judgment"; taskId?: string; runId?: string;
  description: string; outcome: string;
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
  | { type: "omem-bridge:context"; windowId: number };
export type BridgeReply = { ok: true; state?: BridgeState; browser?: { id: string; tabId: number; url: string; title: string } } | { ok: false; error: string };
export interface BridgeSideMessage { type: "omem-bridge:watch"; windowId: number }
export interface BridgeJournalEntry {
  taskId: string; owner: string; expiresAt: number; state: BridgeTaskState;
  /** 先记领取再执行，worker 回收后只交失败或重传结果，不重放有副作用的步骤。 */
  delivery: "running" | "outbox" | "sent"; result?: BrowserResult;
}

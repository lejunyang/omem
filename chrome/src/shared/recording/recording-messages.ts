import type { HookRecordingState } from "../network/page-hook-protocol.ts";
import type { RecordedRequest, RecordingSession, RecordingVersion, StepAction } from "./recording";
import type { RecordOverlaySettings } from "./record-overlay";

// 录制的消息：侧栏 ↔ 后台、页面里的记录脚本 → 后台、DevTools 页面 → 后台。

export const RECORD_CHANGED_MESSAGE = "omem-record:changed";
/** 本人在页面上指了一个元素（或按 Esc 取消，element 为 null），转给侧栏 */
export const RECORD_POINTED_MESSAGE = "omem-record:pointed-relay";
/** 后台 → 被录页面里的记录脚本：录制状态变了（开始、停止、多了几步），页面上的控制条跟着改 */
export const RECORD_PAGE_STATE_MESSAGE = "omem-record:page-state-changed";
/** 后台 → 被录页面里的记录脚本：要截这一步的图了，先把控制条和红框藏起来（hidden: false 时放回来）；藏好了才回复 */
export const RECORD_CAPTURE_MESSAGE = "omem-record:capture";

/**
 * 页面上的控制条要的状态：在不在录、从什么时候开始、记了几步，以及控制条和红框开不开。
 * overlay 由后台代读：storage.local 只对扩展自己的页面开放（令牌在里面，见 background/storage-access.ts），录制脚本读不到。
 */
export interface RecordPageState {
  recording: boolean;
  startedAt: number | null;
  steps: number;
  overlay: RecordOverlaySettings;
}

export type RecordMessage =
  | { type: "omem-record:hook-state" }
  | { type: "omem-record:hook-body"; json: string }
  | { type: "omem-record:state" }
  | { type: "omem-record:start"; goal: string; tabId: number }
  | { type: "omem-record:add-tab"; tabId: number }
  | { type: "omem-record:stop" }
  | { type: "omem-record:resume" }
  | { type: "omem-record:discard"; expected?: RecordingVersion }
  | { type: "omem-record:set-goal"; goal: string; sessionId?: string }
  | { type: "omem-record:point"; tabId?: number }
  | { type: "omem-record:mark"; note: string; element: StepAction | null; tabId?: number }
  | { type: "omem-record:delete-step"; id: string }
  | { type: "omem-record:keepalive" }
  // 页面里的记录脚本
  | { type: "omem-record:event"; event: StepAction & { at: number } }
  | { type: "omem-record:pointed"; element: StepAction | null }
  // 页面里的记录脚本问控制条要显示的状态（注入、页面重新加载以后）
  | { type: "omem-record:page-state" }
  // DevTools 页面：开着时补上请求体和响应体
  | { type: "omem-record:har"; tabId: number; entries: RecordedRequest[] };

export interface RecordStateResponse {
  ok: true;
  session: RecordingSession | null;
}

export type RecordResponse = (HookRecordingState & { ok: true }) | RecordStateResponse | (RecordPageState & { ok: true }) | { ok: boolean; error?: string; needsPermission?: boolean };

const TYPES = new Set([
  "omem-record:hook-state",
  "omem-record:hook-body",
  "omem-record:state",
  "omem-record:start",
  "omem-record:add-tab",
  "omem-record:stop",
  "omem-record:resume",
  "omem-record:discard",
  "omem-record:set-goal",
  "omem-record:point",
  "omem-record:mark",
  "omem-record:delete-step",
  "omem-record:keepalive",
  "omem-record:event",
  "omem-record:pointed",
  "omem-record:page-state",
  "omem-record:har"
]);

export const isRecordMessage = (message: unknown): message is RecordMessage => TYPES.has(String((message as { type?: unknown } | null)?.type));

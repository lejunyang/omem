/** 与 docs/v2/adapters/browser-extension.md「扩展调用约定」一致；不引入宿主的 Node 依赖。 */
export interface ActuatorLocator { role?: string; name?: string; text?: string; css?: string }
export interface ActuatorPoint { x: number; y: number }
export interface ActuatorStep {
  id: string; description?: string;
  action: "navigate" | "open_tab" | "close_tab" | "click" | "fill" | "press_key" | "select_option" | "wait_for" | "extract" | "hover" | "double_click" | "right_click" | "scroll" | "drag" | "upload";
  tab?: "current" | "new_active" | "new_background" | { tabId: number };
  locator?: ActuatorLocator; value?: string; extract?: Record<string, string>;
  point?: ActuatorPoint;
  to?: { locator?: ActuatorLocator; point?: ActuatorPoint; offset?: ActuatorPoint };
  mode?: "auto" | "pointer" | "html5";
  files?: { ref: string; name?: string }[];
  expect?: { urlPattern?: string; appears?: ActuatorLocator; request?: { method: string; urlPattern: string; status?: number } };
  timeoutMs?: number;
}
export interface StepResult { id: string; ok: boolean; actionDone?: boolean; data?: unknown; fileChooser?: { id: string; multiple: boolean; accept: string }; message?: string }
export interface ReplayStepResult extends StepResult { actionDone: boolean }
export interface ReplayCandidate { locator: ActuatorLocator; description?: string; frame?: string }
export interface ReplayProgress { stoppedAt: string; steps: ReplayStepResult[]; text: string; candidates?: ReplayCandidate[]; screenshot?: string }
export type ReplayReason = "missing" | "ambiguous" | "expectation" | "page_error" | "login" | "pending" | "timeout";
export interface ReplayScene {
  stoppedAt: string; reason: ReplayReason; text: string; candidates?: ReplayCandidate[];
  stepNumber: number; step: Omit<ActuatorStep, "value">; actionDone?: boolean; interruptedAfter?: number;
}
export interface BrowserTask {
  taskId: string; runId: string; kind: "tabs" | "read" | "act" | "fetch" | "replay" | "login-state" | "tabs-overview" | "tabs-propose"; skill?: string;
  /** 界面上任务卡的标题（宿主给）；没有时按任务来源写一句。 */
  title?: string;
  runTitle?: string; initiator?: { name?: string; channel?: string; conversationId?: string; conversationTitle?: string };
  tabId?: number; args: Record<string, unknown>; expiresAt: number;
}
export interface BrowserCancel { kind: "cancel"; taskId: string; runId: string }
export interface BrowserResult { ok: boolean; result?: Record<string, unknown>; error?: string; truncated?: string[] }
export interface BridgeWatch { revision: string; watch: { host: string; methods: string[] | null }[]; siteWriteMethods: string[] }
export interface BridgePending { method: string; host: string; path: string; askId: string; runId: string; rule: string | null; body?: string; reason?: string; remember?: boolean }
export interface BridgeJudgment { decision: "allow" | "deny" | "pending"; reason: string; message?: string; askId?: string; rule?: string; skill?: string }
export interface BridgeRequest {
  method: string; url: string; body?: string; bodyTruncated?: boolean; redactedBodyPaths?: string[]; contentType?: string;
}
export interface JudgeInput extends BridgeRequest {
  browserId: string; requestId?: string; taskId?: string; runId?: string; presence: boolean; askId?: string;
  page?: { url: string; title?: string }; progress?: { stoppedAt: string; steps: StepResult[] } | ReplayProgress;
}
export type BridgeHttp = <T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number }) => Promise<T>;
export const BRIDGE_PATH = "/api/browser/bridge";

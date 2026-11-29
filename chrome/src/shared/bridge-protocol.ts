/** 与 docs/v2/browser-extension.md「扩展调用约定」一致；不引入宿主的 Node 依赖。 */
export interface ActuatorLocator { role?: string; name?: string; text?: string; css?: string }
export interface ActuatorStep {
  id: string; description: string;
  action: "navigate" | "open_tab" | "close_tab" | "click" | "fill" | "press_key" | "select_option" | "wait_for" | "extract";
  tab?: "current" | "new_active" | "new_background" | { tabId: number };
  locator?: ActuatorLocator; value?: string; extract?: Record<string, string>;
  expect?: { urlPattern?: string; appears?: ActuatorLocator; request?: { method: string; urlPattern: string; status?: number } };
  timeoutMs?: number;
}
export interface StepResult { id: string; ok: boolean; data?: unknown }
export interface BrowserTask {
  taskId: string; runId: string; kind: "tabs" | "read" | "act" | "fetch";
  tabId?: number; args: Record<string, unknown>; expiresAt: number;
}
export interface BrowserCancel { kind: "cancel"; taskId: string; runId: string }
export interface BrowserResult { ok: boolean; result?: Record<string, unknown>; error?: string; truncated?: string[] }
export interface BridgeWatch { revision: string; watch: { host: string; methods: string[] | null }[]; siteWriteMethods: string[] }
export interface BridgePending { method: string; host: string; path: string; askId: string; runId: string; rule: string | null }
export interface BridgeJudgment { decision: "allow" | "deny" | "pending"; reason: string; message?: string; askId?: string }
export interface BridgeRequest {
  method: string; url: string; body?: string; bodyTruncated?: boolean; contentType?: string;
}
export interface JudgeInput extends BridgeRequest {
  browserId: string; taskId?: string; runId?: string; presence: boolean; askId?: string;
  page?: { url: string; title?: string }; progress?: { stoppedAt: string; steps: StepResult[] };
}
export type BridgeHttp = <T>(path: string, init?: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number }) => Promise<T>;
export const BRIDGE_PATH = "/api/browser/bridge";

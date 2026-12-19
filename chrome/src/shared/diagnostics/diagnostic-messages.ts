export type DiagnosticErrorType = "error" | "unhandledrejection" | "resource" | "console.warn" | "console.error";

export interface DiagnosticError {
  type: DiagnosticErrorType;
  at: number;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  stack?: string;
  snippet?: string;
}

export interface DiagnosticRequest {
  /** 只有本地需要。相同毫秒、相同地址的并发请求也要能分别去掉。 */
  id?: string;
  at: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  error?: string;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  detailsOmitted?: boolean;
  /**
   * 同源换页时请求会保留，侧边栏按当时的页面地址把上一页的分开。
   * 只在扩展里用，发给 omem 前去掉（omem 的接口不收这个字段，见 shared/diagnostics/diagnostic-clip.ts）。
   */
  page?: string;
}

export interface ClipDiagnostic {
  capturedAt: number;
  page: { url: string; title: string; userAgent: string; viewport: { width: number; height: number } };
  errors: DiagnosticError[];
  requests: DiagnosticRequest[];
  storageKeys: { local: string[]; session: string[] };
}

export interface DiagnosticSnapshot {
  diagnostic: ClipDiagnostic;
  screenshot?: string;
}

export interface DiagnosticSummary {
  tabId: number;
  errorCount: number;
  failedRequestCount: number;
  requestCount: number;
  late: boolean;
  /** 接口记录和预装的报错缓冲都需要持续授权。 */
  siteGranted: boolean;
  /** 逐项说明缺的权限；部分材料可读时仍返回成功。 */
  missingPermissions: string[];
}

export type DiagnosticMessage =
  | { type: "omem-diag:summary"; tabId?: number }
  /** screenshot 为 false 时不截图：侧边栏列条目时用（截图有每秒两次的配额，只在发送时截） */
  | { type: "omem-diag:snapshot"; tabId?: number; screenshot?: boolean }
  | { type: "omem-diag:page-changed" }
  | { type: "omem-diag:body"; json: string }
  /** 页面里的诊断桥问“要不要包装 console”：storage.local 只对扩展自己的页面开放，内容脚本不能自己读。 */
  | { type: "omem-diag:console" };

export interface DiagnosticConsoleResponse { ok: true; enabled: boolean }

/** 后台 → 各标签页的诊断桥：管理页改了“包装 console”，已打开的页面立刻跟着开关。 */
export const DIAGNOSTIC_CONSOLE_CHANGED = "omem-diag:console-changed";
export interface DiagnosticConsoleChanged { type: typeof DIAGNOSTIC_CONSOLE_CHANGED; enabled: boolean }

export const DIAGNOSTIC_CHANGED = "omem-diag:changed";
export const DIAGNOSTIC_BODY = "omem:diagnostic-body";
export interface DiagnosticChanged { type: typeof DIAGNOSTIC_CHANGED; tabId: number }

export type DiagnosticResponse =
  | { ok: true; summary: DiagnosticSummary; snapshot?: DiagnosticSnapshot }
  | { ok: false; error: string };

export function isDiagnosticMessageType(type: unknown): boolean {
  return type === "omem-diag:summary" || type === "omem-diag:snapshot" || type === "omem-diag:page-changed" || type === "omem-diag:console" || type === "omem-diag:body";
}

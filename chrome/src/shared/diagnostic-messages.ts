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

export interface FailedRequest {
  at: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  error?: string;
  durationMs?: number;
}

export interface ClipDiagnostic {
  capturedAt: number;
  page: { url: string; title: string; userAgent: string; viewport: { width: number; height: number } };
  errors: DiagnosticError[];
  failedRequests: FailedRequest[];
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
  late: boolean;
  /** 逐项说明缺的权限；部分材料可读时仍返回成功。 */
  missingPermissions: string[];
}

export type DiagnosticMessage =
  | { type: "omem-diag:summary" | "omem-diag:snapshot"; tabId?: number }
  | { type: "omem-diag:page-changed" };

export const DIAGNOSTIC_CHANGED = "omem-diag:changed";
export interface DiagnosticChanged { type: typeof DIAGNOSTIC_CHANGED; tabId: number }

export type DiagnosticResponse =
  | { ok: true; summary: DiagnosticSummary; snapshot?: DiagnosticSnapshot }
  | { ok: false; error: string };

export function isDiagnosticMessageType(type: unknown): boolean {
  return type === "omem-diag:summary" || type === "omem-diag:snapshot" || type === "omem-diag:page-changed";
}

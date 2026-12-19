import { REDACTED, redactUrl, sensitiveKey } from "./diagnostic-network.ts";
import type { ClipDiagnostic, DiagnosticError, DiagnosticRequest } from "./diagnostic-messages.ts";

export const isFailedRequest = (row: DiagnosticRequest) => !!row.error || (row.status ?? 0) >= 400;

/** 日志可能混有 URL、JSON 字段或请求头。字段名沿用录制里的敏感键规则。 */
export function redactDiagnosticText(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>\])]+/gi, (url) => redactUrl(url))
    .replace(/\b(Bearer|Basic)\s+[a-z\d+/_.=~%-]+/gi, "$1 [REDACTED]")
    .split(/\r\n?|\n/).map(line => {
      // Cookie 列表、嵌套对象和带空格的值没有统一结束符，整段遮住以免留下后半截。
      for (const match of line.matchAll(/\b([\w-]+)["']?[ \t]*[:=][ \t]*/g)) {
        if (sensitiveKey(match[1])) return line.slice(0, match.index + match[0].length) + REDACTED;
      }
      return line;
    }).join("\n");
}

/**
 * 浏览器自己去拿站点图标（/favicon.ico）失败不是页面的错，不算失败请求。
 * 只认“根路径下的 favicon.ico、类型是图片或其他”：页面自己写的 <link rel="icon"> 指到别处的仍照记。
 */
export function isBrowserIconRequest(url: string, type: string): boolean {
  if (type !== "image" && type !== "other") return false;
  try {
    return new URL(url).pathname === "/favicon.ico";
  } catch {
    return false;
  }
}

const kinds = new Set(["error", "resource", "unhandledrejection", "console.error", "console.warn"]);

/** 只拷贝协议字段。代码片段由后台从当前文档读取，页面 dump 里自带的片段直接忽略。 */
export function parseBuffer(json: unknown): { late: boolean; errors: DiagnosticError[] } | null {
  if (typeof json !== "string" || json.length > 2_000_000) return null;
  let data;
  try { data = JSON.parse(json); } catch { return null; }
  if (!Array.isArray(data?.errors) || data.errors.length > 70) return null;
  const errors: DiagnosticError[] = [];
  for (const entry of data.errors) {
    if (!entry || !kinds.has(entry.type) || !Number.isFinite(entry.at) || entry.at < 0 || entry.at > 8.64e15 || typeof entry.message !== "string") return null;
    const error: DiagnosticError = { type: entry.type, at: Math.floor(entry.at), message: entry.message.slice(0, 2048) };
    if (typeof entry.file === "string") error.file = entry.file.slice(0, 2000);
    if (typeof entry.stack === "string") error.stack = entry.stack.slice(0, 8192);
    if (Number.isSafeInteger(entry.line) && entry.line > 0) error.line = entry.line;
    if (Number.isSafeInteger(entry.column) && entry.column > 0) error.column = entry.column;
    errors.push(error);
  }
  return { errors, late: data.late === true };
}

/** 先保留每条记录；只有极端输入才缩短字段，确保经过 JSON 转义后也在接口的 200K 字内。 */
export function fitDiagnostic(data: ClipDiagnostic): void {
  if (JSON.stringify(data).length <= 200_000) return;
  for (const entry of data.errors) delete entry.snippet;
  // 不切断 JSON，否则服务端无法再次遮盖。先省去较早的请求详情，始终保留方法、状态和时间。
  let excess = JSON.stringify(data).length - 200_000;
  for (const row of data.requests) {
    if (excess <= 0) return;
    if (!(row.requestHeaders || row.responseHeaders || row.requestBody || row.responseBody)) continue;
    const before = JSON.stringify(row).length;
    delete row.requestHeaders;
    delete row.responseHeaders;
    delete row.requestBody;
    delete row.responseBody;
    row.detailsOmitted = true;
    excess -= before - JSON.stringify(row).length;
  }
  for (let limit = 2048; limit >= 1 && JSON.stringify(data).length > 200_000; limit = Math.floor(limit / 2)) {
    for (const entry of data.errors) {
      if (entry.stack) entry.stack = entry.stack.slice(0, limit);
      entry.message = entry.message.slice(0, limit);
      if (entry.file) entry.file = entry.file.slice(0, limit);
    }
    for (const req of data.requests) {
      req.url = req.url.slice(0, limit);
      if (req.error) req.error = req.error.slice(0, limit);
    }
    for (const keys of [data.storageKeys.local, data.storageKeys.session]) {
      for (let i = 0; i < keys.length; i++) keys[i] = keys[i].slice(0, limit);
    }
  }
}

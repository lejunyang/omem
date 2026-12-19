import { bodyPreview, diagnosticHeaders, MAX_DIAGNOSTIC_BODY, MAX_DIAGNOSTIC_REQUESTS, redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";
import type { DiagnosticRequest } from "../../shared/diagnostics/diagnostic-messages.ts";
import { parseHookBody } from "../../shared/network/page-hook-protocol.ts";

export const safeHeaders = (headers: chrome.webRequest.HttpHeader[] | undefined) =>
  diagnosticHeaders((headers ?? []).map(h => [h.name, h.value ?? ""] as [string, string]));

/** 不读文件或拼接二进制上传。超过预算的正文不能先切再解析，切口可能在一个口令中间。 */
export function safeUpload(body: chrome.webRequest.WebRequestBodyDetails["requestBody"]): Partial<DiagnosticRequest> {
  if (!body || body.error) return {};
  let text = "";
  if (body.formData) {
    const form = new URLSearchParams();
    for (const [key, values] of Object.entries(body.formData)) {
      for (const value of values) form.append(key, String(value));
    }
    text = form.toString();
  } else if (body.raw?.length === 1 && body.raw[0].bytes) {
    if (body.raw[0].bytes.byteLength > MAX_DIAGNOSTIC_BODY * 4) return { detailsOmitted: true };
    text = new TextDecoder().decode(body.raw[0].bytes);
  }
  const preview = bodyPreview(text, text.length > MAX_DIAGNOSTIC_BODY * 4);
  return { ...(preview.body ? { requestBody: preview.body } : {}), ...(preview.truncated ? { detailsOmitted: true } : {}) };
}

/** 每个标签页先留最近一百条的摘要。头和正文共用预算，老请求的详情先让位。 */
export function boundRequests(rows: DiagnosticRequest[]) {
  if (rows.length > MAX_DIAGNOSTIC_REQUESTS) rows.splice(0, rows.length - MAX_DIAGNOSTIC_REQUESTS);
  let left = 150_000;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    for (const key of ["responseBody", "requestBody", "responseHeaders", "requestHeaders"] as const) {
      if (row[key] === undefined) continue;
      const size = JSON.stringify(row[key]).length;
      if (size <= left) left -= size;
      else {
        delete row[key];
        row.detailsOmitted = true;
      }
    }
  }
}

export interface Observation {
  tabId: number;
  at: number;
  method: string;
  url: string;
  documentId?: string;
  frameId: number;
  stale?: boolean;
  details: Partial<DiagnosticRequest>;
  body?: { status: number; responseBody?: string; detailsOmitted?: boolean };
  row?: DiagnosticRequest;
}

/** 网络结束和页面读完正文的先后没有保证。只补已有的请求，不从网页事件凭空建立记录。 */
export function matchBody(observations: Iterable<Observation>, sender: chrome.runtime.MessageSender, json: unknown) {
  const body = parseHookBody(json);
  if (!body || body.sessionId !== "diagnostic" || body.mocked || !sender.documentId || !body.status) return;
  const url = redactUrl(body.url).split("#")[0];
  const matches = [...observations].filter(r =>
    !r.stale && !r.body && r.tabId === sender.tab?.id && r.documentId === sender.documentId && r.frameId === sender.frameId &&
    r.method === body.method && r.url === url && Math.abs(r.at - body.at) <= 3000 &&
    (!r.row || (r.row.status === body.status && r.row.at >= body.at)));
  // 同址并发又无法区分的宁可只留请求头、响应头，不能把甲的正文配给乙。
  if (matches.length !== 1) return;
  const match = matches[0];
  const preview = bodyPreview(body.body);
  match.body = { status: body.status, responseBody: preview.body, detailsOmitted: body.truncated || preview.truncated };
  return match;
}

export function attachBody(observation: Observation) {
  const { row, body } = observation;
  if (!row || !body || row.status !== body.status) return;
  if (body.detailsOmitted) row.detailsOmitted = true;
  if (body.responseBody) row.responseBody = body.responseBody;
  // 记下已配对，释放正文引用，避免绕过标签页的总量限制。
  observation.body = { status: body.status };
}

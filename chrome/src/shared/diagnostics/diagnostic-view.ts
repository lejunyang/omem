import type { ClipDiagnostic, DiagnosticError, DiagnosticRequest } from "./diagnostic-messages";
import { redactUrl } from "./diagnostic-network.ts";

// 侧边栏「诊断」页的纯函数（设计稿 side-diag，设计说明 chrome/docs/changes/surfaces/design.md 3.3）：
// 把后台的快照整理成列表（同一处报错合成一条带 ×N）、去掉的条目怎么认、发送前怎么剔掉、调用栈和代码片段怎么显示。
// 去掉的条目按 key 认：快照每次重取都是新对象，key 只用不会变的字段（种类、信息、位置；请求是时间、方法、地址）。

export type DiagnosticFilter = "all" | "errors" | "requests" | "console";

export interface DiagnosticEntry {
  key: string;
  /** errors：异常、拒绝、资源失败；console：console.warn / error；requests：接口和失败请求 */
  group: "errors" | "console" | "requests";
  /** 最近一次的时间（列表按它倒序） */
  at: number;
  /** 同一处报错出现了几次 */
  times: number;
  error?: DiagnosticError;
  request?: DiagnosticRequest;
}

export function errorKey(error: DiagnosticError): string {
  return ["e", error.type, error.message, error.file ?? "", error.line ?? "", error.column ?? ""].join("\u0000");
}

export function requestKey(request: DiagnosticRequest): string {
  if (request.id) return "r:" + request.id;
  return ["r", request.at, request.method, request.url].join("\u0000");
}

/** 列表：同一处报错（种类、信息、位置都一样）合成一条，记次数、取最近的那次；请求一条一条列。按时间倒序。 */
export function diagnosticEntries(diagnostic: ClipDiagnostic): DiagnosticEntry[] {
  const errors = new Map<string, DiagnosticEntry>();
  for (const error of diagnostic.errors) {
    const key = errorKey(error);
    const seen = errors.get(key);
    if (seen) {
      seen.times += 1;
      if (error.at >= seen.at) Object.assign(seen, { at: error.at, error: { ...error, snippet: error.snippet ?? seen.error?.snippet } });
      continue;
    }
    errors.set(key, { key, group: error.type.startsWith("console.") ? "console" : "errors", at: error.at, times: 1, error });
  }
  const requests = diagnostic.requests.map((request): DiagnosticEntry => ({ key: requestKey(request), group: "requests", at: request.at, times: 1, request }));
  return [...errors.values(), ...requests].sort((a, b) => b.at - a.at);
}

/** 分段上的数：按次数算，成功请求也算，去掉的不传进来就不算。 */
export function filterCounts(entries: readonly DiagnosticEntry[]): Record<DiagnosticFilter, number> {
  const counts = { all: 0, errors: 0, requests: 0, console: 0 };
  for (const entry of entries) {
    counts.all += entry.times;
    counts[entry.group] += entry.times;
  }
  return counts;
}

export function matchesFilter(entry: DiagnosticEntry, filter: DiagnosticFilter): boolean {
  return filter === "all" || entry.group === filter;
}

/** 发送前剔掉本人去掉的条目：报错按 key 去掉同一处的全部次数，请求逐条。 */
export function withoutRemoved(diagnostic: ClipDiagnostic, removed: ReadonlySet<string>): ClipDiagnostic {
  return {
    ...diagnostic,
    errors: diagnostic.errors.filter((error) => !removed.has(errorKey(error))),
    requests: diagnostic.requests.filter((request) => !removed.has(requestKey(request)))
  };
}

/** 选定一条后即使后台有新请求进来，也只发选中的那一条。已经被挤出缓冲时禁止退回全量。 */
export function forAnalysis(diagnostic: ClipDiagnostic, only: string | null, details: boolean): ClipDiagnostic {
  const requests = only ? diagnostic.requests.filter(row => requestKey(row) === only) : diagnostic.requests;
  if (only && requests.length !== 1) throw new Error("选中的请求已不在列表中，请重新选择。");
  return {
    ...diagnostic,
    errors: only ? [] : diagnostic.errors,
    requests: details ? requests : requests.map(({ requestBody, responseBody, requestHeaders, responseHeaders, detailsOmitted, ...row }) => row)
  };
}

/** 一条报错左上角的种类：异常取错误类名（TypeError），拒绝、资源各有名字，console 原样。后面跟的信息去掉这个前缀。 */
export function errorLabel(error: DiagnosticError): { kind: string; message: string } {
  if (error.type === "console.warn" || error.type === "console.error") return { kind: error.type, message: error.message };
  if (error.type === "resource") return { kind: "资源", message: error.file ? `${error.message}：${error.file}` : error.message };
  const match = /^(?:Uncaught\s+)?(?:\(in promise\)\s+)?([A-Z][\w$]*(?:Error|Exception))(?::\s*|$)/.exec(error.message);
  if (match) return { kind: match[1], message: error.message.slice(match[0].length) || match[1] };
  return { kind: error.type === "unhandledrejection" ? "Promise 拒绝" : "报错", message: error.message.replace(/^Uncaught\s+/, "") };
}

/** 位置：文件名（不带目录和查询）加行号，“RefundDrawer.tsx:88”。 */
export function shortLocation(error: Pick<DiagnosticError, "file" | "line">): string {
  if (!error.file) return "";
  const name = error.file.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").pop() || error.file;
  return error.line ? `${name}:${error.line}` : name;
}

/** 请求的地址：和页面同源时只写路径和查询，跨站时写主机和路径（不写协议）。 */
export function requestPath(url: string, pageUrl: string): string {
  try {
    const target = new URL(url);
    const page = new URL(pageUrl);
    const path = `${target.pathname}${target.search}`;
    return target.origin === page.origin ? path : `${target.host}${path}`;
  } catch {
    return url;
  }
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  return ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;
}

export function isWriteMethod(method: string): boolean {
  return /^(POST|PUT|PATCH|DELETE)$/i.test(method);
}

/**
 * 调用栈分成自己的代码和依赖库：依赖库（node_modules、vendor、框架的打包文件、扩展脚本）的帧只报一个数，
 * 折成一行“还有 N 层，都在依赖库里”。第一行是错误信息本身的（不以 at 开头）去掉。
 * 判断只看路径特征，猜错的后果只是该展开的被折起来，不影响发给 omem 的内容（发的是完整的栈）。
 */
const LIBRARY_FRAME = /node_modules|\/vendor[./-]|[/.]chunk-|react-dom|\.min\.js|webpack\/bootstrap|chrome-extension:|<anonymous>|\(native\)/;
export function splitStack(stack: string | undefined): { own: string[]; lib: string[] } {
  const frames = (stack ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at ") || /@\S+:\d+/.test(line));
  const own: string[] = [];
  const lib: string[] = [];
  for (const frame of frames) (LIBRARY_FRAME.test(frame) ? lib : own).push(frame);
  return { own, lib };
}

/**
 * 代码片段（后台 diagnostic-snippets.ts 的格式：每行“> 88 | 代码”或“  87 | 代码”，> 是出错行）：
 * 只取出错行前后 around 行给侧边栏看（发给 omem 的仍是前后各十五行）。格式对不上返回 null。
 */
export function snippetWindow(snippet: string | undefined, around = 3): { start: number; mark: number; code: string } | null {
  if (!snippet) return null;
  const rows = snippet.split("\n").map((line) => /^(>| ) ?(\d+) \| ?(.*)$/.exec(line));
  if (!rows.length || rows.some((row) => !row)) return null;
  const parsed = rows.map((row) => ({ mark: row![1] === ">", no: Number(row![2]), code: row![3] }));
  const at = parsed.findIndex((row) => row.mark);
  if (at < 0) return null;
  const slice = parsed.slice(Math.max(0, at - around), at + around + 1);
  return { start: slice[0].no, mark: parsed[at].no, code: slice.map((row) => row.code).join("\n") };
}

/**
 * 同一个标签页里同源换页时保留请求（跨源才清），每条记着发生时的页面地址
 * （遮盖后的）。和当前地址按同一套遮盖比较；没记地址的（旧数据、刚装好扩展）算当前页的，不往下藏。
 * 报错不分：页面缓冲随文档重建，留下的都是当前文档的。
 */
export function isPreviousPage(entry: DiagnosticEntry, pageUrl: string): boolean {
  const page = entry.request?.page;
  if (!page || !pageUrl) return false;
  try {
    return redactUrl(pageUrl) !== page;
  } catch {
    return false;
  }
}

/** 源和路径都没变算同一页（只改了查询或片段）：这时保留本人去掉的条目；换了页才清掉。 */
export function samePage(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return a === b;
  }
}

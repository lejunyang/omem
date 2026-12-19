import { parseV8Stack } from "../../shared/network/page-hook-protocol.ts";
import type { DiagnosticError } from "../../shared/diagnostics/diagnostic-messages.ts";
import { redactDiagnosticText } from "../../shared/diagnostics/diagnostic-data.ts";

interface Location { index: number; file: string; line: number; column: number }

/** 只看第一帧；跳过跨站帧时不能误把下一帧认成出错位置。重复的文件只取一次。 */
export function snippetLocations(errors: DiagnosticError[], pageUrl: string): Location[] {
  const origin = new URL(pageUrl).origin;
  const files = new Set<string>();
  const locations: Location[] = [];
  for (const [index, error] of errors.entries()) {
    const frame = parseV8Stack(error.stack)[0];
    if (!frame || frame.lineNumber === null || frame.columnNumber === null || !URL.canParse(frame.url)) continue;
    const url = new URL(frame.url);
    if (url.origin !== origin || !/^https?:$/.test(url.protocol) || url.username || url.password) continue;
    if (!files.has(url.href) && files.size >= 5) continue;
    files.add(url.href);
    locations.push({ index, file: url.href, line: frame.lineNumber + 1, column: frame.columnNumber + 1 });
  }
  return locations;
}

/** 此函数整体序列化后在 ISOLATED world 运行，不能引用模块变量。 */
export async function readScriptLines(file: string, targets: { line: number; column: number }[]): Promise<string[]> {
  const url = new URL(file);
  if (url.origin !== location.origin || !/^https?:$/.test(url.protocol)) return [];
  // 页面可以伪造栈；只读当前文档或浏览器实际加载过的脚本，禁止跟随重定向到别的地址。
  const loaded = performance.getEntriesByName(file, "resource").some((e) => (e as PerformanceResourceTiming).initiatorType === "script");
  if (!loaded && file.split("#")[0] !== location.href.split("#")[0]) return [];
  const res = await fetch(file, { cache: "force-cache", redirect: "error", signal: AbortSignal.timeout(3000) });
  const reader = res.body?.getReader();
  if (!res.ok || !reader) return [];
  const decoder = new TextDecoder();
  let source = "", bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 4 * 1024 * 1024) { await reader.cancel(); return []; }
    source += decoder.decode(value, { stream: true });
  }
  const lines = (source + decoder.decode()).split(/\r\n?|\n/);
  return targets.map(({ line, column }) => {
    if (!Number.isSafeInteger(line) || line < 1 || line > lines.length) return "";
    const first = Math.max(1, line - 15);
    return lines.slice(first - 1, line + 15).map((text, offset) => {
      const n = first + offset;
      const position = n === line ? Math.min(text.length, Math.max(0, column - 1)) : 0;
      const start = text.length > 600 ? Math.max(0, position - 300) : 0;
      const end = text.length > 600 ? (n === line ? position + 300 : 600) : text.length;
      return (n === line ? "> " : "  ") + n + " | " + (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
    }).join("\n");
  });
}

// 隔离世界取源码也会被 Chrome 算作这个标签页的 XHR。若当作新接口，快照会触发下一次快照。
// 只在当前文档读这一份源码期间排除该地址，不能按 .js 后缀过滤网页自己发出的接口请求。
const reading = new Map<string, number>();
const scriptKey = (tabId: number, documentId: string, file: string) => JSON.stringify([tabId, documentId, file.split("#")[0]]);
export function readingSnippet(tabId: number, documentId: string | undefined, file: string): boolean {
  return !!documentId && reading.has(scriptKey(tabId, documentId, file));
}

export async function addSnippets(tabId: number, documentId: string, pageUrl: string, errors: DiagnosticError[]) {
  const files = new Map<string, Location[]>();
  for (const loc of snippetLocations(errors, pageUrl)) {
    const targets = files.get(loc.file) ?? [];
    targets.push(loc);
    files.set(loc.file, targets);
  }
  await Promise.all([...files].map(async ([file, targets]) => {
    const key = scriptKey(tabId, documentId, file);
    reading.set(key, (reading.get(key) ?? 0) + 1);
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] }, func: readScriptLines, args: [file, targets]
    }).catch(() => []).finally(() => {
      const left = reading.get(key)! - 1;
      if (left) reading.set(key, left);
      else reading.delete(key);
    });
    for (const [i, loc] of targets.entries()) {
      const snippet = reply?.result?.[i];
      if (typeof snippet === "string" && snippet.length > 0) {
        errors[loc.index].snippet = redactDiagnosticText(snippet).slice(0, 24_000);
      }
    }
  }));
}

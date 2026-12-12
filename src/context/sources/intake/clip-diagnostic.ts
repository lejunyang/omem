import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { REDACTED, redactUrl, sensitiveKey } from "../../../adapters/remote/recording/redact.ts";

const str = (limit: number) => z.string().max(limit);
const time = z.number().nonnegative().max(8.64e15);
const position = z.int().nonnegative();
const keys = z.array(str(256)).max(200);
export const diagnosticSchema = z.strictObject({
  capturedAt: time,
  page: z.strictObject({
    url: str(8000), title: str(1000), userAgent: str(1000),
    viewport: z.strictObject({ width: position, height: position }),
  }),
  errors: z.array(z.strictObject({
    type: z.enum(["error", "unhandledrejection", "console.error", "console.warn", "resource"]),
    at: time, message: str(2048), file: str(8000).optional(), line: position.optional(), column: position.optional(),
    stack: str(16_384).optional(), snippet: str(24_000).optional(),
  })).max(70),
  failedRequests: z.array(z.strictObject({
    at: time, method: str(32), url: str(8000), type: str(80),
    status: z.int().min(0).max(999).optional(), error: str(2048).optional(), durationMs: z.number().nonnegative().optional(),
  })).max(30),
  storageKeys: z.strictObject({ local: keys, session: keys }),
}).refine(d => JSON.stringify(d).length <= 200_000, "诊断数据超过 200,000 字符");

type Diagnostic = z.infer<typeof diagnosticSchema>;

/** Only web addresses carry useful locations here. Other schemes can contain the entire document. */
export const diagnosticUrl = (url: string) => /^https?:\/\//i.test(url) ? redactUrl(url) : "[REDACTED URL]";

/** Messages, source lines and stack frames are free text. A header or assignment can have a
 * quoted value, a cookie list or an object: hide the rest of that line after a sensitive name. */
export function diagnosticText(text: string) {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\b(Bearer|Basic)[ \t]+[\w+/=.~-]+/gi, (_, scheme: string) => `${scheme} ${REDACTED}`);
  // Consume complete URLs before looking for assignments inside them. Preserve ordinary query
  // parameters and the text after a URL (e.g. another frame or a console error description).
  const parts = /https?:\/\/[^\s"'<>\x60)]+|(?<![\w-])([\w-]+)["']?[ \t]*[:=][ \t]*/gi;
  let result = "", start = 0;
  for (let match; (match = parts.exec(normalized));) {
    const key = match[1];
    if (key && !sensitiveKey(key)) continue;
    result += normalized.slice(start, match.index);
    if (key) {
      result += match[0] + REDACTED;
      const rest = normalized.slice(parts.lastIndex);
      // A value continuing on another line or opening a structured value has no reliable line boundary.
      if (/^(?:\n|[[{\x60])/.test(rest)) return result;
      const end = normalized.indexOf("\n", parts.lastIndex);
      if (end < 0) return result;
      parts.lastIndex = end;
    } else {
      result += diagnosticUrl(match[0]);
    }
    start = parts.lastIndex;
  }
  return result + normalized.slice(start);
}

const inline = (s: string) => diagnosticText(s).replace(/\s+/g, " ").trim();
const cell = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("|", "\\|");

function fenced(text: string) {
  const content = diagnosticText(text);
  const ticks = Math.max(2, ...Array.from(content.matchAll(/`+/g), m => m[0].length)) + 1;
  const fence = "`".repeat(ticks);
  return `\n\n${fence}\n${content}\n${fence}`;
}

/** All strings used during fitting have already been redacted. Drop whole blocks to keep fences and rows intact. */
export function diagnosticMarkdown(d: Diagnostic, budget: number) {
  const { page } = d;
  const header = `## 网页诊断\n\n页面：${inline(page.title)} · ${diagnosticUrl(page.url)} · ${page.viewport.width}×${page.viewport.height} · ${inline(page.userAgent)} · ${new Date(d.capturedAt).toISOString()}`;
  const errors = [...d.errors].sort((a, b) => a.at - b.at).map(e => {
    const file = e.file ? inline(e.file) : "";
    const location = [file, e.line, e.column].filter(x => x !== undefined && x !== "").join(":");
    return {
      text: `- ${new Date(e.at).toISOString()} ${e.type} ${inline(e.message)}${location ? `（${location}）` : ""}${e.stack ? fenced(e.stack) : ""}`,
      snippet: e.snippet ? fenced(e.snippet) : "",
      console: e.type.startsWith("console."),
    };
  });
  const requests = d.failedRequests.map(r => {
    const values = [new Date(r.at).toISOString(), inline(r.method), diagnosticUrl(r.url), inline(r.type), r.status?.toString() ?? "", inline(r.error ?? ""), r.durationMs?.toString() ?? ""];
    return `| ${values.map(cell).join(" | ")} |`;
  });
  const tail = [
    requests.length ? ["### 失败请求", "", "| 时间 | 方法 | 地址 | 类型 | 状态 | 错误 | 耗时（ms） |", "| --- | --- | --- | --- | --- | --- | --- |", ...requests].join("\n") : "",
    ...(["local", "session"] as const).filter(k => d.storageKeys[k].length).map(k => `${k}Storage 键名：${d.storageKeys[k].map(inline).join("、")}`),
  ].filter(Boolean).join("\n\n");
  let snippets = 0, consoles = 0;
  const render = () => [
    header,
    errors.length ? ["### 报错", ...errors.map(e => e.text + e.snippet)].join("\n\n") : "",
    tail,
    snippets || consoles ? `因长度限制，已省略 ${snippets} 个代码片段、${consoles} 条 console 记录。` : "",
  ].filter(Boolean).join("\n\n");
  let markdown = render();
  for (const e of errors) {
    if (markdown.length <= budget) break;
    if (!e.snippet) continue;
    e.snippet = "";
    snippets++;
    markdown = render();
  }
  while (markdown.length > budget) {
    const oldest = errors.findIndex(e => e.console);
    if (oldest === -1) throw new HttpError(413, "省略代码片段和 console 记录后正文仍超过 60,000 字符，请减少诊断条目或缩短提问");
    errors.splice(oldest, 1);
    consoles++;
    markdown = render();
  }
  return markdown;
}

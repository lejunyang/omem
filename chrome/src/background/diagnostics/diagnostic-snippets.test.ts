import { afterEach, expect, it, vi } from "vitest";
import { readScriptLines, snippetLocations } from "./diagnostic-snippets.ts";
import { parseBuffer, redactDiagnosticText, fitDiagnostic } from "../../shared/diagnostics/diagnostic-data.ts";
import type { DiagnosticError } from "../../shared/diagnostics/diagnostic-messages.ts";
const page = "https://example.test";
const error = (url: string): DiagnosticError => ({ type: "error", message: "示例", at: 1, stack: "Error\n    at f (" + url + ":18:400)" });

afterEach(() => vi.unstubAllGlobals());

it("同源第一帧按文件去重，最多五个文件", () => {
  const cross = error("https://other.test/c.js");
  cross.stack += "\n    at g (" + page + "/app.js:10:1)";
  const records = [cross, ...[1, 2, 3, 4, 5, 6, 1].map(i => error(page + "/" + i + ".js"))];
  expect(snippetLocations(records, page).map(x => x.index)).toEqual([1, 2, 3, 4, 5, 7]);
});

it("代码取前后十五行，标记出错行并围绕列号截取；伪造的文件不用 fetch", async () => {
  vi.stubGlobal("location", new URL(page));
  vi.stubGlobal("performance", { getEntriesByName: (file: string) => file.endsWith("app.js") ? [{ initiatorType: "script" }] : [] });
  const lines = Array.from({ length: 40 }, (_, i) => String(i + 1));
  lines[17] = "x".repeat(400) + "出错" + "y".repeat(400);
  const fetch = vi.fn(async () => new Response(lines.join("\r\n")));
  vi.stubGlobal("fetch", fetch);
  const [code] = await readScriptLines(page + "/app.js", [{ line: 18, column: 401 }]);
  expect(code.split("\n")).toHaveLength(31);
  expect(code.split("\n")[15]).toBe("> 18 | …" + "x".repeat(300) + "出错" + "y".repeat(298) + "…");
  expect(code).toMatch(/^  3 \| 3/);
  expect(code).toMatch(/33 \| 33$/);
  expect(await readScriptLines(page + "/not-loaded", [])).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("页面快照只收声明的字段，异常结构和超大消息被拒绝或限长", () => {
  const raw = { ...error(page + "/app.js"), message: "x".repeat(2100), snippet: "伪造", command: "ignored" };
  const parsed = parseBuffer(JSON.stringify({ errors: [raw], late: true }));
  expect(parsed?.late).toBe(true);
  expect(parsed?.errors[0].message.length).toBe(2048);
  expect(parsed?.errors[0]).not.toHaveProperty("snippet");
  expect(parseBuffer(JSON.stringify({ errors: [{ ...raw, type: "unknown" }] }))).toBeNull();
  expect(parseBuffer({ errors: [] })).toBeNull();
  expect(parseBuffer("x".repeat(2_000_001))).toBeNull();
});

it("自由文本、调用栈与代码中的敏感键共用录制规则，含转义的最坏情况也能上传", () => {
  const text = redactDiagnosticText('reason access_token="sample token"\nat f (https://user:sample@example.test/a.js?code=sample:1:2)\nAuthorization: Bearer sample\nCookie: id=sample; a=sample');
  expect(text).not.toContain("sample");
  expect(text).toContain("at f");
  const data = { capturedAt: 1, page: { url: page, title: "", userAgent: "", viewport: { width: 1, height: 1 } }, errors: Array.from({length:70}, () => ({ ...error(page), stack: "\0".repeat(8192) })), failedRequests: [], storageKeys: { local: [], session: [] } };
  fitDiagnostic(data);
  expect(JSON.stringify(data).length).toBeLessThanOrEqual(200_000);
  expect(data.errors).toHaveLength(70);
});

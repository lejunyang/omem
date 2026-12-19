import { expect, it } from "vitest";
import { bodyPreview, diagnosticBody, diagnosticHeaders, MAX_DIAGNOSTIC_BODY, redactUrl } from "./diagnostic-network.ts";

it("大型响应先去掉敏感信息，再缩短成合法 JSON，末尾的错误信息也留下", () => {
  const json = JSON.stringify({
    rows: Array.from({ length: 800 }, () => ({ name: "条目", token: "private-token", value: "较长的内容".repeat(12) })),
    ok: false, message: "余量不足", sessionId: "private-session"
  });
  const { body, truncated } = bodyPreview(json);
  expect(truncated).toBe(true);
  expect(body.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_BODY);
  expect(body).not.toContain("private");
  expect(JSON.parse(body)).toMatchObject({ ok: false, message: "余量不足", sessionId: "[REDACTED]" });
  expect(JSON.parse(body).rows.length).toBeGreaterThan(0);
  expect(JSON.parse(body).rows.length).toBeLessThan(800);
  expect(diagnosticBody(body)).toBe(body);
});

it("不解析中途切断的流，不能安全拆分的正文不保留原文", () => {
  expect(bodyPreview('{"ok":false,"key":"private', true)).toEqual({ body: "", truncated: true });
  expect(bodyPreview("一段含 private 的文本").body).not.toContain("private");
  expect(bodyPreview("name=private" + "x".repeat(MAX_DIAGNOSTIC_BODY))).toEqual({ body: "", truncated: true });
});

it("保留普通头、重复参数和业务字段，遮盖凭据、签名和会话标识", () => {
  const headers = diagnosticHeaders([
    ["X-Trace", "record-1"], ["X-Trace", "record-2"], ["X-CSRF", "private"],
    ["Authentication", "Bearer private"], ["Set-Cookie", "private"], ["__proto__", "private"],
    ["X-App", "token=private"]
  ]);
  expect(headers).toMatchObject({ "X-Trace": "record-1, record-2", "X-CSRF": "[REDACTED]" });
  expect(JSON.stringify(headers)).not.toContain("private");
  const url = redactUrl("https://example.test/api?tag=a&session_id=private&tag=b&signature=private");
  expect(url).not.toContain("private");
  expect(new URL(url).searchParams.getAll("tag")).toEqual(["a", "b"]);
  expect(redactUrl(url)).toBe(url);
  const json = diagnosticBody(JSON.stringify({ ok: false, url, nested: { text: "Bearer private", token: "private" } }));
  expect(json).not.toContain("private");
  expect(diagnosticBody(json!)).toBe(json);
});

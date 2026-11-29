import { expect, test } from "vitest";
import { actuatorPattern, locateCandidates, LOGIN_RULES, loginReason } from "./actuator.ts";
import { limitBrowserResult, utf8Prefix } from "./bridge-results.ts";
const rows = [
  { role: "button", name: "提交", text: "提交", css: "#save" },
  { role: "link", name: "详情", text: "查看详情", css: "#detail" },
  { role: "button", name: "提交", text: "提交", css: "#save2" }
];
test("定位按语义、文字、CSS 顺序，歧义时停止并带候选", () => {
  expect(locateCandidates(rows, { role: "link", name: "详情", css: "#save" }, [0])).toMatchObject({ index: 1 });
  expect(locateCandidates(rows, { name: "未找到", text: "查看详情" }, [0])).toMatchObject({ index: 1 });
  expect(locateCandidates(rows, { name: "未找到", text: "不存在", css: "#save" }, [0])).toMatchObject({ index: 0 });
  expect(locateCandidates(rows, { role: "button", name: "提交", css: "#save" }, [0])).toEqual({ reason: "ambiguous", candidates: [rows[0], rows[2]] });
  expect(locateCandidates(rows, { css: "#gone" })).toMatchObject({ reason: "missing" });
});
test("登录规则表覆盖密码、验证码和名单外登录主机", () => {
  for (const rule of LOGIN_RULES) expect(loginReason({ visibleRules: [rule.id], url: "https://example.test", sites: ["example.test"] })).toBe(rule.description);
  expect(loginReason({ visibleRules: [], url: "https://login.example.test", sites: ["app.example.test"] })).toContain("登录站点");
  expect(loginReason({ visibleRules: [], url: "https://catalog.example.test", sites: ["app.example.test"] })).toBeUndefined();
  expect(loginReason({ visibleRules: [], url: "https://login.example.test", sites: ["*.example.test"] })).toBeUndefined();
});
test("预期地址的星号匹配，正则字符按字面解释", () => {
  expect(actuatorPattern("https://example.test/orders/*?done=1", "https://example.test/orders/2?done=1")).toBe(true);
  expect(actuatorPattern("https://example.test/", "https://exampleXtest/")).toBe(false);
});
test("结果先遮盖，再按字节截断；超大结构退为前缀，图片超限整张省略", () => {
  expect(utf8Prefix("你好😀!", 9)).toBe("你好");
  const result = limitBrowserResult({ ok: true, result: { text: "token=secret https://example.test/?token=hidden", data: { password: "hidden", normal: "值" }, candidates: [{ text: "Bearer token-secret" }] } });
  expect(JSON.stringify(result)).not.toContain("hidden"); expect(JSON.stringify(result)).not.toContain("token-secret");
  const large = limitBrowserResult({ ok: true, result: { text: "字".repeat(80_000), data: "字".repeat(80_000), screenshot: "a".repeat(4 * 1024 * 1024 + 1) } });
  expect(large.truncated).toEqual(["data", "text", "screenshot"]);
  expect(large.result?.screenshot).toBeUndefined(); expect(large.result?.jsonPrefix).toBeDefined();
  expect(new TextEncoder().encode(large.result?.text as string).length).toBeLessThanOrEqual(200_000);
});
test("接口响应沿用录制遮盖，不认识或截断的正文整体隐藏", () => {
  expect(limitBrowserResult({ ok: true, result: { contentType: "application/json", text: '{"name":"项目 A","token":"hidden"}' } }).result?.text).toBe('{"name":"项目 A","token":"[REDACTED]"}');
  expect(limitBrowserResult({ ok: true, result: { contentType: "application/json", text: '{"token":"hidden' } }).result?.text).toBe("[REDACTED OPAQUE BODY]");
});

import { expect, test } from "vitest";
import { actuatorPattern, locateCandidates, LOGIN_RULES, loginReason } from "./actuator.ts";
import { parseDomReply } from "./actuator-messages.ts";
import { limitBrowserResult, paginateBrowserText, redactPageText, utf8Prefix } from "../bridge/bridge-results.ts";
const rows = [
  { role: "button", name: "提交", text: "提交", css: "#save" },
  { role: "link", name: "详情", text: "查看详情", css: "#detail" },
  { role: "button", name: "提交", text: "提交", css: "#save2" }
];
test("定位按语义、文字、CSS 顺序，歧义时停止并带候选", () => {
  expect(locateCandidates(rows, { role: "link", name: "详情", css: "#save" }, [0])).toMatchObject({ index: 1 });
  expect(locateCandidates(rows, { name: "未找到", text: "查看详情" }, [0])).toMatchObject({ index: 1 });
  expect(locateCandidates(rows, { name: "未找到", text: "不存在", css: "#save" }, [0])).toMatchObject({ index: 0 });
  expect(locateCandidates(rows, { role: "button", name: "提交", css: "#save" }, [0])).toEqual({ reason: "ambiguous", candidates: [rows[0], rows[2]], rank: 0 });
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
test.each([
  { name: "长中文原本一页读完", text: "甲乙丙丁".repeat(25_000), limit: 100_000, ends: [66_666, 100_000] },
  { name: "字节边界落在 emoji 内", text: `${"甲".repeat(66_666)}😀乙`, limit: 100_000, ends: [66_666, 66_669] },
  { name: "limit 取最大值时不能拆开代理对", text: `${"a".repeat(199_999)}😀b`, limit: 200_000, ends: [199_999, 200_002] },
  { name: "两种预算恰好用完", text: `${"a".repeat(200_000)}b`, limit: 200_000, ends: [200_000, 200_001] },
  { name: "limit 取最小值时仍能读取单个 UTF-16 单位", text: "甲乙", limit: 1, ends: [1, 2] },
])("$name 的正文经结果限长后可以按游标拼回", ({ text, limit, ends }) => {
  let start = 0;
  const pages = [];
  for (const end of ends) {
    const domReply = parseDomReply({ ok: true, ...paginateBrowserText(text, start, limit) });
    const { ok, ...result } = domReply;
    const reply = limitBrowserResult({ ok, result });
    const page = reply.result?.text as string;
    expect(reply.truncated).toBeUndefined();
    expect(page).toBe(text.slice(start, end));
    expect(page.length).toBeLessThanOrEqual(limit);
    expect(new TextEncoder().encode(page).length).toBeLessThanOrEqual(200_000);
    expect(reply.result?.nextStart).toBe(end < text.length ? start + page.length : undefined);
    pages.push(page);
    start = reply.result?.nextStart as number;
  }
  expect(pages.join("")).toBe(text);
});
test("limit 为 1 遇到代理对时保留起点，改用 2 后可继续", () => {
  const text = "甲😀乙";
  const first = paginateBrowserText(text, 0, 1);
  expect(first).toEqual({ text: "甲", nextStart: 1 });
  const start = first.nextStart!;
  expect(() => paginateBrowserText(text, start, 1)).toThrow("请保留当前 start，将 limit 调到至少 2 后重读");
  expect(paginateBrowserText(text, start, 2)).toEqual({ text: "😀", nextStart: 3 });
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

test("页面正文与录制共用敏感键规则，字段别名和回跳地址都遮盖", async () => {
  const { redactPageText } = await import("../bridge/bridge-results.ts");
  const text = 'pwd=one ticket=two session_credential=three code=four return_url=five normal=six "api-key":"seven"';
  expect(redactPageText(text)).toBe('pwd=[REDACTED] ticket=[REDACTED] session_credential=[REDACTED] code=[REDACTED] return_url=[REDACTED] normal=six "api-key":[REDACTED]');
});

test.each([
  { credential: { user: "sample", value: "object-secret" }, amount: 5 },
  { credential: [{ value: "array-secret" }], amount: 5 },
  [{ credential: { value: "nested-secret" }, amount: 5 }],
])("完整 JSON 正文遮盖凭据对象和数组，普通字段仍可读取：%j", config => {
  const text = JSON.stringify(config, null, 2);
  const safe = redactPageText(text);
  expect(safe).not.toMatch(/object-secret|array-secret|nested-secret|sample/);
  const expected = Array.isArray(config) ? [{ credential: "[REDACTED]", amount: 5 }] : { credential: "[REDACTED]", amount: 5 };
  expect(JSON.parse(safe)).toEqual(expected);
  expect(redactPageText(safe)).toBe(safe);
  expect(limitBrowserResult({ ok: true, result: { text } }).result?.text).toBe(safe);
});

test("JSON 普通字段内的文本仍遮盖 Bearer、敏感键和地址查询", () => {
  const safe = JSON.parse(redactPageText(JSON.stringify({ note: "Bearer bearer-secret pwd=text-secret", link: "https://example.test/?token=url-secret", amount: 5 })));
  expect(safe).toEqual({ note: "Bearer [REDACTED] pwd=[REDACTED]", link: "https://example.test/?token=%5BREDACTED%5D", amount: 5 });
});

test("普通缩进 JSON 保持原文，遮盖只替换敏感值的范围", () => {
  const ordinary = ' {\n  "amount": 5, "items": [true, null, {"note":"[normal]"}], "url":"https://example.test"\n} ';
  expect(redactPageText(ordinary)).toBe(ordinary);
  const config = ' {\n  "credential": {"value":"hidden", "items":["one", {"value":"two"}]},\n  "amount": 5\n} ';
  expect(redactPageText(config)).toBe(' {\n  "credential": "[REDACTED]",\n  "amount": 5\n} ');
});

test("JSON 引号与转义键不改变敏感值范围，重复字段仍逐个遮盖", () => {
  const config = '{"cred\\u0065ntial":{"value":"}\\\"["},"credential":[1,2],"note":"normal","amount":5}';
  const safe = redactPageText(config);
  expect(safe).toBe('{"cred\\u0065ntial":"[REDACTED]","credential":"[REDACTED]","note":"normal","amount":5}');
  expect(redactPageText(safe)).toBe(safe);
});

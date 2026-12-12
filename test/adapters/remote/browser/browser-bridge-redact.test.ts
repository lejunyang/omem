import { expect, it } from "vitest";
import { redactedBodyPaths } from "../../../../src/adapters/remote/bridge/browser-bridge-redact.ts";
import { redactBody } from "../../../../src/adapters/remote/recording/redact.ts";
import { redactedBodyPaths as extensionPaths } from "../../../../chrome/src/shared/bridge/bridge-redaction.ts";
import { redactBody as extensionBody } from "../../../../chrome/src/shared/recording/recording.ts";

it("宿主与扩展都保留字面对象键边界，点号、括号、引号和转义字符不会变成嵌套路径", () => {
  const keys = ["amount.secret", "amount[0].secret", 'amount."secret"', "amount\\secret", "amount secret", "凭据.secret"];
  const body = JSON.stringify({ items: [{ amount: 5, ...Object.fromEntries(keys.map(key => [key, "synthetic-value"])), payload: { secret: "nested-value" } }] });
  const expected = [...keys.map(key => `$.items[0][${JSON.stringify(key)}]`), "$.items[0].payload.secret"];
  expect(redactedBodyPaths(redactBody(body), body)).toEqual(expected);
  expect(extensionPaths(extensionBody(body), body)).toEqual(expected);
});

it("按实际正文转换旧扩展的字面点号标记，保留没有占位符的 URL 遮盖标记", () => {
  const body = JSON.stringify({ items: [{ amount: 5, "amount.secret": "[REDACTED]", url: "https://example.test/" }] });
  expect(redactedBodyPaths(body, body, ["$.items[0].amount.secret", '$.items[0]["amount.secret"]', "$.items[0].url"]))
    .toEqual(['$.items[0]["amount.secret"]', "$.items[0].url"]);
});

it.each([true, false])("完整嵌套路径优先于同名旧别名，flatFirst=%s", flatFirst => {
  const payment = { url: "https://example.test/" };
  const body = JSON.stringify(flatFirst ? { "payment.url": "metadata", payment } : { payment, "payment.url": "metadata" });
  expect(redactedBodyPaths(body, body, ["$.payment.url"])).toEqual(["$.payment.url"]);
  expect(redactedBodyPaths(body, body, ['$["payment.url"]'])).toEqual(['$["payment.url"]']);
});

it.each([true, false])("歧义旧别名保留全部候选，flatFirst=%s", flatFirst => {
  const flat = { url: "https://example.test/" }, payment = { "route.url": "https://example.test/" };
  const body = JSON.stringify(flatFirst ? { "payment.route": flat, payment } : { payment, "payment.route": flat });
  expect(redactedBodyPaths(body, body, ["$.payment.route.url"]).sort())
    .toEqual(['$["payment.route"].url', '$.payment["route.url"]'].sort());
});

it("无法按正文还原的上报路径保留未知状态，不当成字段规则未命中", () => {
  expect(redactedBodyPaths('{"amount":5}', undefined, ["$.missing.secret"])).toEqual(["$"]);
  expect(redactedBodyPaths(undefined, undefined, ["$.secret"])).toEqual(["$"]);
});

it("特殊键的转义后路径仍受原扫描长度上限约束", () => {
  const body = JSON.stringify({ ['"'.repeat(300) + "secret"]: "synthetic-value" });
  expect(redactedBodyPaths(redactBody(body), body)).toEqual(["$"]);
  expect(extensionPaths(extensionBody(body), body)).toEqual(["$"]);
});

it("节点、归并后的路径数和总长度超限仍将整个正文标为未知", () => {
  expect(redactedBodyPaths(JSON.stringify(Array.from({ length: 1100 }, () => 1)))).toEqual(["$"]);
  const value = Object.fromEntries(Array.from({ length: 257 }, (_, i) => ["field" + i, "value"]));
  expect(redactedBodyPaths(JSON.stringify(value), undefined, Object.keys(value).map(key => "$." + key))).toEqual(["$"]);
  const long = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ["x".repeat(420) + i, "value"]));
  expect(redactedBodyPaths(JSON.stringify(long), undefined, Object.keys(long).map(key => "$." + key))).toEqual(["$"]);
});

import { expect, test } from "vitest";
import { redactBody } from "../recording/recording.ts";

test("遮盖保留 JSON 字段路径，数组、整段不透明和扫描上限均可识别", async () => {
  const { redactedBodyPaths } = await import("./bridge-redaction.ts");
  expect(redactedBodyPaths(redactBody('{"items":[{"token":"secret","amount":5}],"url":"https://example.test/?token=secret"}'))).toEqual(["$.items[0].token", "$.url"]);
  expect(redactedBodyPaths(redactBody("opaque text"))).toEqual(["$"]);
  expect(redactedBodyPaths(JSON.stringify(Array.from({ length: 1100 }, () => 1)))).toEqual(["$"]);
});

test("字面点号与括号键使用 JSON 引号，和嵌套字段保持不同路径", async () => {
  const { redactedBodyPaths } = await import("./bridge-redaction.ts");
  const body = JSON.stringify({ items: [{ amount: 5, "amount.secret": "synthetic-value", "amount[0].secret": "synthetic-value", payload: { secret: "synthetic-value" } }] });
  expect(redactedBodyPaths(redactBody(body), body)).toEqual(['$.items[0]["amount.secret"]', '$.items[0]["amount[0].secret"]', "$.items[0].payload.secret"]);
});

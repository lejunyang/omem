import { expect, test } from "vitest";
import { redactBody } from "./recording.ts";

test("遮盖保留 JSON 字段路径，数组、整段不透明和扫描上限均可识别", async () => {
  const { redactedBodyPaths } = await import("./bridge-redaction.ts");
  expect(redactedBodyPaths(redactBody('{"items":[{"token":"secret","amount":5}],"url":"https://example.test/?token=secret"}'))).toEqual(["$.items[0].token", "$.url"]);
  expect(redactedBodyPaths(redactBody("opaque text"))).toEqual(["$"]);
  expect(redactedBodyPaths(JSON.stringify(Array.from({ length: 1100 }, () => 1)))).toEqual(["$"]);
});

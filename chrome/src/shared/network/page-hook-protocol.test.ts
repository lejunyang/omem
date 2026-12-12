import { expect, it } from "vitest";
import { BODY_LIMIT } from "../recording/recording.ts";
import { HOOK_BODY_JSON_LIMIT, parseHookBody } from "./page-hook-protocol.ts";

const body = { sessionId: "r", method: "GET", url: "https://example.test/api", status: 200, type: "Fetch", mimeType: "application/json", body: '{}', truncated: false, mocked: false, at: 1 };
it("只收固定形状，拒绝伪造字段、错误类型和长度超限", () => {
  expect(parseHookBody(JSON.stringify(body))).toEqual(body);
  for (const value of [null, [], {}, { ...body, execute: "script" }, { ...body, body: "x".repeat(BODY_LIMIT + 1) }, { ...body, url: "javascript:alert(1)" }, { ...body, at: "1" }, { ...body, type: "Script" }, { ...body, mocked: 1 }, { ...body, status: -1 }, { ...body, method: "get" }, { ...body, sessionId: "x".repeat(101) }, { ...body, mimeType: "x".repeat(257) }, { ...body, url: "https://example.test/" + "x".repeat(8192) }]) {
    expect(parseHookBody(JSON.stringify(value))).toBeNull();
  }
  expect(parseHookBody(body)).toBeNull();
  expect(parseHookBody("{" )).toBeNull();
  expect(parseHookBody(" ".repeat(HOOK_BODY_JSON_LIMIT + 1))).toBeNull();
  expect(parseHookBody(JSON.stringify({ ...body, body: "\u0000".repeat(BODY_LIMIT) }))).not.toBeNull();
});

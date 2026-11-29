import { expect, test } from "vitest";
import { createBridgeRequests } from "./bridge-requests.ts";

test("获准请求保持等待到发送完成；错误归属原文档", async () => {
  const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, error => errors.push(error));
  requests.start("request", { frameId: 0, documentId: "first" });
  let done = false; const waiting = Promise.all(requests.pending()).then(() => { done = true; });
  await Promise.resolve(); expect(done).toBe(false);
  requests.finish({ id: "request", epoch: "task", ok: false, error: "错误文档" }, { frameId: 0, documentId: "second" });
  expect(requests.pending()).toHaveLength(1); expect(errors).toEqual([]);
  requests.finish({ id: "request", epoch: "task", ok: false, error: "请求失败" }, { frameId: 0, documentId: "first" });
  await waiting; expect(errors).toEqual(["请求失败"]); expect(requests.pending()).toEqual([]);
  requests.close();
});

test("正常完成与任务取消都会结束等待，取消后不接受迟到完成", async () => {
  const abort = new AbortController(); const errors: string[] = [];
  const requests = createBridgeRequests(abort.signal, error => errors.push(error));
  const document = { frameId: 0, documentId: "page" };
  requests.start("sent", document); requests.finish({ id: "sent", epoch: "task", ok: true }, document);
  expect(requests.pending()).toEqual([]);
  requests.start("cancelled", document); const pending = Promise.all(requests.pending());
  abort.abort(new Error("任务到期")); await pending;
  expect(requests.pending()).toEqual([]);
  requests.finish({ id: "cancelled", epoch: "task", ok: false, error: "迟到" }, document);
  expect(errors).toEqual([]);
});

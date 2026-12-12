import { expect, test } from "vitest";
import { blobFacts, describeFile, formDataSummary, uploadSize } from "./upload-summary.ts";
import { gateBody } from "../../inject/hook/hook-gate.ts";

test("FormData 的摘要：字段照写，文件只写名字、大小、类型，不带内容", () => {
  const data = new FormData();
  data.append("note", "报销");
  data.append("file", new File(["hello"], "a.txt", { type: "text/plain" }));
  const summary = formDataSummary(data);
  expect(summary.files).toEqual([{ field: "file", name: "a.txt", size: 5, type: "text/plain" }]);
  expect(new URLSearchParams(summary.body).get("file")).toBe("[文件 a.txt · 5 字节 · text/plain]");
  expect(summary.body).not.toContain("hello");
  expect(describeFile(blobFacts(new Blob(["xy"])))).toBe("[文件 未命名 · 2 字节]");
});

test("交给判定的正文：有文件的 FormData、Blob、二进制都只给摘要并标 truncated；纯字段的 FormData 照旧", async () => {
  const files = new FormData(); files.append("file", new File(["hello"], "a.txt", { type: "text/plain" }));
  expect(await gateBody(files)).toMatchObject({ bodyTruncated: true, body: expect.stringContaining("a.txt") });
  expect((await gateBody(files)).body).not.toContain("hello");
  expect(await gateBody(new Blob(["hello"], { type: "image/png" }))).toEqual({ body: "[文件 未命名 · 5 字节 · image/png]", bodyTruncated: true });
  expect(await gateBody(new Uint8Array(3))).toEqual({ body: "[二进制 3 字节]", bodyTruncated: true });
  const fields = new FormData(); fields.append("a", "1");
  expect(await gateBody(fields)).toEqual({ body: "a=1" });
});

test("上传总量的估算", () => {
  const data = new FormData(); data.append("k", "v"); data.append("f", new File(["hello"], "a.txt"));
  expect(uploadSize(data)).toBe(1 + 1 + 1 + 5);
  expect(uploadSize("中")).toBe(3);
  expect(uploadSize(new Uint8Array(4))).toBe(4);
  expect(uploadSize(null)).toBe(0);
});

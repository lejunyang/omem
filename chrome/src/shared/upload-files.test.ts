import { expect, test } from "vitest";
import { decodeUploadFiles, encodeUploadFiles, MAX_UPLOAD_BYTES } from "./upload-files.ts";
test("上传载荷可还原文件名、类型和全部字节", async () => {
  const packed = encodeUploadFiles([{ name: "sample.txt", type: "text/plain", bytes: new TextEncoder().encode("sample-file-content").buffer }]);
  const [file] = decodeUploadFiles(packed);
  expect(file!.name).toBe("sample.txt"); expect(file!.type).toBe("text/plain"); expect(file!.size).toBe(19);
  expect(await file!.text()).toBe("sample-file-content");
});
test("文件数量、总大小和页面通道固定字段都有边界", () => {
  expect(() => encodeUploadFiles([])).toThrow();
  expect(() => encodeUploadFiles([{ name: "large.txt", type: "", bytes: new ArrayBuffer(MAX_UPLOAD_BYTES + 1) }])).toThrow();
  for (const raw of [[], [{ name: "x", type: "", base64: "!!" }], [{ name: "x", type: "", base64: "", action: "click" }], Array(11).fill({ name: "x", type: "", base64: "" })]) expect(() => decodeUploadFiles(raw)).toThrow();
});

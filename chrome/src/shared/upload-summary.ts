// 带文件的写请求交给判定时的正文摘要：字段照常，文件只写名字、大小、类型，不带内容。
// 为什么不带内容：判定和待批准卡片看的是“往哪里传了什么文件”，文件本身可能很大，也可能是本人不想离开浏览器的东西；
// 摘要不等于完整正文，所以调用方一律标 bodyTruncated（字段规则读不到文件内容，只给单次批准）。
// 只用 Blob / File / FormData 的公开属性，MAIN world、隔离世界和测试里都能跑。

export interface FileFacts { field?: string; name: string; size: number; type: string }

/** 一个文件在摘要里的样子：[文件 报销单.pdf · 12345 字节 · application/pdf] */
export function describeFile(file: FileFacts): string {
  return `[文件 ${file.name || "未命名"} · ${file.size} 字节${file.type ? ` · ${file.type}` : ""}]`;
}

export function blobFacts(blob: Blob, field?: string): FileFacts {
  return { ...(field !== undefined && { field }), name: typeof File !== "undefined" && blob instanceof File ? blob.name : "", size: blob.size, type: blob.type };
}

/** FormData 的摘要：字段 urlencoded，文件换成 describeFile；files 给 XHR 估算上传总量、给表单核对用。 */
export function formDataSummary(data: FormData): { body: string; files: FileFacts[] } {
  const files: FileFacts[] = [];
  const pairs: [string, string][] = [];
  for (const [key, value] of data) {
    if (typeof value === "string") pairs.push([key, value]);
    else { const facts = blobFacts(value, key); files.push(facts); pairs.push([key, describeFile(facts)]); }
  }
  return { body: new URLSearchParams(pairs).toString(), files };
}

/** 上传的总字节数（XHR 模拟 upload 进度用）：字符串按 UTF-8 算，FormData 不含分隔符开销，只是近似。 */
export function uploadSize(body: unknown): number {
  if (body == null) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength;
  if (body instanceof FormData) {
    let total = 0;
    for (const [key, value] of body) total += new TextEncoder().encode(key).byteLength + (typeof value === "string" ? new TextEncoder().encode(value).byteLength : value.size);
    return total;
  }
  return 0;
}

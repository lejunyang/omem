import type { ActuatorStep, BrowserTask } from "../bridge/bridge-protocol.ts";
/** 文件来源由宿主接线；执行器只负责把已取得的文件交到任务页面。 */
export type UploadFileSource = (task: BrowserTask, step: ActuatorStep) => Promise<{ name: string; type: string; bytes: ArrayBuffer }[]>;
export interface UploadFileData { name: string; type: string; base64: string }
export interface FileChooser { id: string; multiple: boolean; accept: string }
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export function encodeUploadFiles(files: Awaited<ReturnType<UploadFileSource>>): UploadFileData[] {
  if (!files.length || files.length > 10 || files.reduce((n, f) => n + f.bytes.byteLength, 0) > MAX_UPLOAD_BYTES) throw new Error("上传需1–10个文件，合计不超过20MiB");
  return files.map(file => {
    if (!file.name || file.name.length > 255 || file.type.length > 256) throw new Error("上传文件名或类型过长");
    const bytes = new Uint8Array(file.bytes); let binary = "";
    for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
    return { name: file.name, type: file.type, base64: btoa(binary) };
  });
}
/** 页面可见通道的载荷只认限长固定字段；不从载荷派生其他页面动作。 */
export function decodeUploadFiles(raw: unknown): File[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 10 || JSON.stringify(raw).length > MAX_UPLOAD_BYTES * 1.4 + 10_000) throw new Error("上传文件载荷格式不对或过大");
  let total = 0;
  return raw.map(value => {
    const file = value as UploadFileData;
    if (!file || Object.keys(file).some(k => !["name", "type", "base64"].includes(k)) || typeof file.name !== "string" || !file.name || file.name.length > 255 || typeof file.type !== "string" || file.type.length > 256 || typeof file.base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.base64)) throw new Error("上传文件载荷格式不对");
    const bytes = Uint8Array.from(atob(file.base64), char => char.charCodeAt(0));
    total += bytes.length; if (total > MAX_UPLOAD_BYTES) throw new Error("上传文件超过20MiB");
    return new File([bytes], file.name, { type: file.type });
  });
}
export function fileTransfer(files: File[]): DataTransfer {
  const transfer = new DataTransfer(); for (const file of files) transfer.items.add(file); return transfer;
}
export function inputFiles(input: HTMLInputElement, files: File[]) {
  if (!input.multiple && files.length > 1) throw new Error("文件输入框不接受多个文件");
  input.files = fileTransfer(files).files;
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

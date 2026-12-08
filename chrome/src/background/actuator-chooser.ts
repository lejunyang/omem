import type { FileChooserCommand, FileChooserReply } from "../inject/file-chooser.ts";

/** 只调用打包的页面适配器，MAIN 回包仍按固定形状校验，不把页面字段当执行指令。 */
export async function chooserCommand(tabId: number, documentId: string, command: FileChooserCommand): Promise<FileChooserReply> {
  const [reply] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: "MAIN", injectImmediately: true,
    func: (c: FileChooserCommand) => (globalThis as typeof globalThis & { __omemFileChooser?: (c: FileChooserCommand) => FileChooserReply }).__omemFileChooser?.(c) ?? { ok: true }, args: [command] });
  const raw = reply?.result;
  if (!raw || typeof raw.ok !== "boolean" || JSON.stringify(raw).length > 5000) throw new Error("文件选择框回包格式不对");
  const chooser = raw.chooser;
  if (chooser && (typeof chooser.id !== "string" || !/^\d{1,16}$/.test(chooser.id) || typeof chooser.multiple !== "boolean" || typeof chooser.accept !== "string" || chooser.accept.length > 1000 || !Number.isFinite(raw.at))) throw new Error("文件选择框回包格式不对");
  return { ok: raw.ok, ...(typeof raw.error === "string" && { error: raw.error.slice(0, 2000) }),
    ...(chooser && { chooser: { id: chooser.id, multiple: chooser.multiple, accept: chooser.accept }, at: raw.at }) };
}
export async function startChooser(tabId: number, documentId: string, taskId: string, expiresAt: number) {
  await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: "MAIN", files: ["inject/file-chooser.js"], injectImmediately: true });
  return chooserCommand(tabId, documentId, { kind: "start", taskId, expiresAt });
}

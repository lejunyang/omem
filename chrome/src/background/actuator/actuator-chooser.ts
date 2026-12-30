import type { FileChooserCommand, FileChooserReply } from "../../inject/file-chooser.ts";

/** 只调用打包的页面适配器，MAIN 返回的结果仍按固定形状校验，不把页面字段当执行指令。 */
export async function chooserCommand(tabId: number, documentId: string, command: FileChooserCommand): Promise<FileChooserReply> {
  const [reply] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: "MAIN", injectImmediately: true,
    func: (c: FileChooserCommand) => (globalThis as typeof globalThis & { __omemFileChooser?: (c: FileChooserCommand) => FileChooserReply }).__omemFileChooser?.(c)
      ?? (c.kind === "upload" ? { ok: false, error: "这个框架没有文件选择框，请重新触发" } : { ok: true }), args: [command] });
  const raw = reply?.result;
  // sandbox 未开 allow-scripts 时 MAIN world 返回 null；普通步骤仍可在隔离世界执行。
  if (raw === null) return command.kind === "upload" ? { ok: false, error: "这个框架的页面脚本被禁用，无法向文件选择框交文件，请改用 upload 定位文件输入框" } : { ok: true };
  if (!raw || typeof raw.ok !== "boolean" || JSON.stringify(raw).length > 5000) throw new Error("文件选择框返回的数据格式不对");
  const chooser = raw.chooser;
  if (chooser && (typeof chooser.id !== "string" || !/^\d{1,16}$/.test(chooser.id) || typeof chooser.multiple !== "boolean" || typeof chooser.accept !== "string" || chooser.accept.length > 1000 || !Number.isFinite(raw.at))) throw new Error("文件选择框返回的数据格式不对");
  return { ok: raw.ok, ...(typeof raw.error === "string" && { error: raw.error.slice(0, 2000) }),
    ...(chooser && { chooser: { id: chooser.id, multiple: chooser.multiple, accept: chooser.accept }, at: raw.at }) };
}
export async function startChooser(tabId: number, documentId: string, taskId: string, expiresAt: number) {
  await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: "MAIN", files: ["inject/file-chooser.js"], injectImmediately: true });
  return chooserCommand(tabId, documentId, { kind: "start", taskId, expiresAt });
}

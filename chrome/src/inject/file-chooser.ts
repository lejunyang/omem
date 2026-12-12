import { decodeUploadFiles, inputFiles, type FileChooser, type UploadFileData } from "../shared/actuator/upload-files.ts";

export type FileChooserCommand = { kind: "start"; taskId: string; expiresAt: number } | { kind: "current" } | { kind: "clear" } | { kind: "upload"; id: string; files: UploadFileData[] };
export interface FileChooserReply { ok: boolean; chooser?: FileChooser; at?: number; error?: string }
const target = globalThis as typeof globalThis & { __omemFileChooser?: (command: FileChooserCommand) => FileChooserReply };
if (!target.__omemFileChooser) {
  let taskId = ""; let expiresAt = 0; let sequence = 0; let current: { input: HTMLInputElement; id: string; at: number } | undefined;
  let click: typeof HTMLInputElement.prototype.click | undefined;
  let picker: typeof HTMLInputElement.prototype.showPicker | undefined;
  const active = () => taskId && Date.now() < expiresAt;
  function record(input: HTMLInputElement) {
    current = { input, id: `${++sequence}`, at: Date.now() };
  }
  const wrappedClick = function(this: HTMLInputElement) {
    if (active() && this.type === "file") record(this);
    else click!.call(this);
  };
  const wrappedPicker = function(this: HTMLInputElement) {
    if (active() && this.type === "file") record(this);
    else picker!.call(this);
  };
  function clear() {
    if (HTMLInputElement.prototype.click === wrappedClick) HTMLInputElement.prototype.click = click!;
    if (HTMLInputElement.prototype.showPicker === wrappedPicker) HTMLInputElement.prototype.showPicker = picker!;
    taskId = ""; current = undefined;
  }
  // MAIN world 持有引用：很多页面临时创建 file input，调用 click 后马上丢弃。
  target.__omemFileChooser = command => {
    try {
      if (command.kind === "clear") { clear(); return { ok: true }; }
      if (command.kind === "start") {
        if (command.taskId !== taskId) {
          clear(); taskId = command.taskId;
          click = HTMLInputElement.prototype.click; picker = HTMLInputElement.prototype.showPicker;
          HTMLInputElement.prototype.click = wrappedClick;
          HTMLInputElement.prototype.showPicker = wrappedPicker;
        }
        expiresAt = command.expiresAt;
      } else if (command.kind === "upload") {
        if (!active() || current?.id !== command.id) throw new Error("文件选择框已失效，请重新触发");
        // 内容通过扩展的 MAIN world 页面通道传入。页面看得见这些字节，文件本来就交给这个页面。
        inputFiles(current.input, decodeUploadFiles(command.files));
        current = undefined; return { ok: true };
      }
      return { ok: true, ...(active() && current && { chooser: { id: current.id, multiple: current.input.multiple, accept: current.input.accept.slice(0, 1000) }, at: current.at }) };
    } catch (error) { return { ok: false, error: (error as Error).message.slice(0, 2000) }; }
  };
}

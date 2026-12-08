import { afterEach, expect, test, vi } from "vitest";
import type { FileChooserCommand, FileChooserReply } from "./file-chooser.ts";
type ChooserGlobal = typeof globalThis & { __omemFileChooser?: (c: FileChooserCommand) => FileChooserReply };
afterEach(() => { delete (globalThis as ChooserGlobal).__omemFileChooser; vi.unstubAllGlobals(); vi.useRealTimers(); });
async function fixture() {
  vi.resetModules();
  class Input extends EventTarget {
    type = "file"; multiple = false; accept = ".txt"; files: File[] = []; opened = 0;
    click() { this.opened++; } showPicker() { this.opened++; }
  }
  class Transfer {
    files: File[] = []; items = { add: (file: File) => this.files.push(file) };
  }
  const click = Input.prototype.click; const picker = Input.prototype.showPicker;
  vi.stubGlobal("HTMLInputElement", Input); vi.stubGlobal("DataTransfer", Transfer);
  await import("./file-chooser.ts");
  return { Input, click, picker, command: (globalThis as ChooserGlobal).__omemFileChooser! };
}
test.each(["click", "showPicker"] as const)("未挂 DOM 的 %s 留引用，upload 交文件并触发 input/change，结束恢复原型", async method => {
  const { Input, command, click, picker } = await fixture();
  command({ kind: "start", taskId: "task", expiresAt: Date.now() + 1000 });
  const input = new Input(); let events = "";
  input.addEventListener("input", () => events += "input "); input.addEventListener("change", () => events += "change");
  input[method]();
  const current = command({ kind: "current" });
  expect(current.chooser).toMatchObject({ multiple: false, accept: ".txt" }); expect(input.opened).toBe(0);
  expect(command({ kind: "upload", id: current.chooser!.id, files: [{ name: "sample.txt", type: "text/plain", base64: btoa("sample") }] }).ok).toBe(true);
  expect(await input.files[0]!.text()).toBe("sample"); expect(events).toBe("input change");
  command({ kind: "clear" }); expect(Input.prototype.click).toBe(click); expect(Input.prototype.showPicker).toBe(picker);
});
test("任务切换不沿用旧选择框，超时回到原生点击，多个文件遵循 multiple", async () => {
  vi.useFakeTimers();
  const { Input, command } = await fixture();
  command({ kind: "start", taskId: "first", expiresAt: Date.now() + 1000 }); const input = new Input(); input.click();
  const old = command({ kind: "current" }).chooser!;
  const files = Array(2).fill({ name: "sample.txt", type: "text/plain", base64: btoa("sample") });
  expect(command({ kind: "upload", id: old.id, files }).ok).toBe(false);
  command({ kind: "start", taskId: "second", expiresAt: Date.now() + 1000 });
  expect(command({ kind: "current" }).chooser).toBeUndefined(); expect(command({ kind: "upload", id: old.id, files }).ok).toBe(false);
  vi.advanceTimersByTime(1001); input.click(); expect(input.opened).toBe(1);
});

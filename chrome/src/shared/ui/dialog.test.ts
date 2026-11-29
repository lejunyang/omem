import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelTopDialog, closeDialog, confirmDialog, dialogs, type Focusable, promptDialog, setActiveElementReader } from "./dialog";

function fakeFocus() {
  return { focus: vi.fn<() => void>(), isConnected: true } satisfies Focusable;
}

afterEach(() => {
  dialogs.stack.splice(0);
  setActiveElementReader(() => null);
});

describe("确认框和输入框", () => {
  it("确认得到 true，取消得到 false；关上后焦点还给打开前的按钮", async () => {
    const button = fakeFocus();
    setActiveElementReader(() => button);
    const answer = confirmDialog("删除这条？", { danger: true });
    expect(dialogs.stack).toHaveLength(1);
    closeDialog(dialogs.stack[0].id, true);
    await expect(answer).resolves.toBe(true);
    expect(button.focus).toHaveBeenCalledTimes(1);

    const second = confirmDialog("再删一条？");
    cancelTopDialog();
    await expect(second).resolves.toBe(false);
    expect(dialogs.stack).toHaveLength(0);
  });

  it("叠了两层时各还各的焦点", async () => {
    const first = fakeFocus();
    const second = fakeFocus();
    setActiveElementReader(() => first);
    const outer = promptDialog("名字", { value: "示例" });
    setActiveElementReader(() => second);
    const inner = confirmDialog("确定？");
    cancelTopDialog();
    await expect(inner).resolves.toBe(false);
    expect(second.focus).toHaveBeenCalledTimes(1);
    expect(first.focus).not.toHaveBeenCalled();
    closeDialog(dialogs.stack[0].id, "改过的名字");
    await expect(outer).resolves.toBe("改过的名字");
    expect(first.focus).toHaveBeenCalledTimes(1);
  });

  it("打开前的元素已经不在页面上时不还焦点；输入框取消得到 null", async () => {
    const gone = { focus: vi.fn<() => void>(), isConnected: false };
    setActiveElementReader(() => gone);
    const answer = promptDialog("名字");
    cancelTopDialog();
    await expect(answer).resolves.toBeNull();
    expect(gone.focus).not.toHaveBeenCalled();
  });
});

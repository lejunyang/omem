import { reactive } from "vue";

// 页面里的确认框和输入框，代替 window.confirm / window.prompt（照 omem 网页 lib/dialog）。
// 调用 confirmDialog / promptDialog 得到一个 Promise，UiDialogHost 负责画（每个用 shared/ui 的页面放一个）。
// 焦点：打开时记下当时的焦点，关上时还给它（那个元素已经不在页面上就不还）；叠了几层时各还各的。

/** 能拿回焦点的东西：页面里是 HTMLElement，测试里是假对象。 */
export interface Focusable {
  focus: () => void;
  isConnected?: boolean;
}

export interface DialogRequest {
  id: number;
  kind: "confirm" | "prompt";
  title: string;
  message?: string;
  okText: string;
  cancelText: string;
  danger?: boolean;
  text: string;
  placeholder?: string;
  /** 打开时焦点在哪：关上后还给它 */
  returnTo: Focusable | null;
  resolve: (value: boolean | string | null) => void;
}

export const dialogs = reactive<{ stack: DialogRequest[] }>({ stack: [] });
let seq = 0;

/** 读当前焦点；页面外（单元测试、service worker）没有 document 时是 null。 */
let activeElement: () => Focusable | null = () => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null));
/** 测试用：换掉“当前焦点”的读法。 */
export function setActiveElementReader(reader: () => Focusable | null): void {
  activeElement = reader;
}

interface CommonOptions {
  message?: string;
  okText?: string;
  cancelText?: string;
  /** 删除这类做了不能撤回的：确定按钮用红底 */
  danger?: boolean;
}

export function confirmDialog(title: string, options: CommonOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    dialogs.stack.push({
      id: ++seq,
      kind: "confirm",
      title,
      message: options.message,
      okText: options.okText ?? "确定",
      cancelText: options.cancelText ?? "取消",
      danger: options.danger,
      text: "",
      returnTo: activeElement(),
      resolve: (value) => resolve(value === true)
    });
  });
}

/** 让本人填一行字；取消时得到 null。 */
export function promptDialog(title: string, options: CommonOptions & { value?: string; placeholder?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    dialogs.stack.push({
      id: ++seq,
      kind: "prompt",
      title,
      message: options.message,
      okText: options.okText ?? "确定",
      cancelText: options.cancelText ?? "取消",
      danger: options.danger,
      text: options.value ?? "",
      placeholder: options.placeholder,
      returnTo: activeElement(),
      resolve: (value) => resolve(typeof value === "string" ? value : null)
    });
  });
}

/** 关掉一个对话框并给出结果，焦点还给它打开前的地方。 */
export function closeDialog(id: number, value: boolean | string | null): void {
  const index = dialogs.stack.findIndex((item) => item.id === id);
  if (index < 0) return;
  const [request] = dialogs.stack.splice(index, 1);
  request.resolve(value);
  const target = request.returnTo;
  if (target && target.isConnected !== false) target.focus();
}

/** 取消最上面那个（Esc、点遮罩）：确认框得到 false，输入框得到 null。 */
export function cancelTopDialog(): void {
  const top = dialogs.stack[dialogs.stack.length - 1];
  if (top) closeDialog(top.id, top.kind === "confirm" ? false : null);
}

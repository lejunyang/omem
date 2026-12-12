import { DIAGNOSTIC_READY, DIAGNOSTIC_CHANGED, DIAGNOSTIC_CONSOLE_OFF, DIAGNOSTIC_CONSOLE_ON } from "../../shared/diagnostics/diagnostic-console";
import { parseV8Stack } from "../../shared/network/page-hook-protocol";
import { GATE_HANDSHAKE_FAILURE, parseHandshakeFailure } from "../../shared/bridge/bridge-hook.ts";

interface RuntimeEntry {
  type: "error" | "unhandledrejection" | "resource" | "console.warn" | "console.error";
  at: number;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  stack?: string;
}

declare global {
  interface Window {
    __omemRuntimeBuffer?: { readonly late: boolean; dump(): string; setConsoleEnabled(enabled: boolean): void };
  }
}

const MESSAGE_LIMIT = 2048;
const STACK_LIMIT = 8192;

/** 只读少量自有数据属性。循环对象到第二层就停止，页面的 getter、toJSON 不参与摘要。 */
function describe(value: unknown, depth = 0): string {
  try {
    if (typeof value === "function") return "[Function]";
    if (value === null || typeof value !== "object") return String(value).slice(0, MESSAGE_LIMIT);
    if (value instanceof Node) return ("<" + value.nodeName.toLowerCase() + ">").slice(0, MESSAGE_LIMIT);
    if (value instanceof Error) {
      const message = Object.getOwnPropertyDescriptor(value, "message")?.value;
      return typeof message === "string" ? message.slice(0, MESSAGE_LIMIT) : "Error";
    }
    const array = Array.isArray(value);
    if (depth >= 2) return array ? "[Array]" : "[Object]";
    const parts: string[] = [];
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (parts.length === 8) {
        parts.push("…");
        break;
      }
      const property = Object.getOwnPropertyDescriptor(value, key);
      const text = property && "value" in property ? describe(property.value, depth + 1) : "[Getter]";
      parts.push(array ? text : `${key.slice(0, MESSAGE_LIMIT)}: ${text}`);
    }
    return (array ? `[${parts.join(", ")}]` : `{${parts.join(", ")}}`).slice(0, MESSAGE_LIMIT);
  } catch {
    // Proxy 可以拒绝枚举或读取属性；仍保留同一条消息里的其他参数。
    return "[Object]";
  }
}

function summarize(args: unknown[]): string {
  let message = "";
  for (const arg of args) {
    message += (message ? " " : "") + describe(arg);
    if (message.length >= MESSAGE_LIMIT) break;
  }
  return message.slice(0, MESSAGE_LIMIT);
}

/** 拒绝原因可以是任意值。只从真正的 Error 取栈。 */
function errorStack(reason: unknown): string | undefined {
  try {
    const stack = reason instanceof Error ? reason.stack : undefined;
    return typeof stack === "string" ? stack.slice(0, STACK_LIMIT) : undefined;
  } catch {
    return undefined;
  }
}

/** 异常事件自带行列；Promise 和 console 记录从 V8 调用栈取第一处页面位置。 */
function stackLocation(stack: string | undefined) {
  const frame = parseV8Stack(stack)[0];
  return frame ? { file: frame.url, line: frame.lineNumber! + 1, column: frame.columnNumber! + 1 } : {};
}

/** MAIN 与页面共享内建对象，页面的 getter 或自定义的 DOM 方法可能抛错。 */
function observe(record: () => void): void {
  try { record(); } catch { /* 采集失败不打断页面，也不写 console 造成递归。 */ }
}

/** 入口决定是否现注入；重复注入沿用原缓冲及首次安装时机。 */
export function installRuntimeBuffer(late: boolean): void {
  if (Object.hasOwn(window, "__omemRuntimeBuffer")) return;
  const entries: RuntimeEntry[] = [];
  function add(entry: RuntimeEntry) {
    entries.push(entry);
    // 两类独立淘汰，保留发生顺序（同一毫秒也可能交错写入）。
    const isConsole = entry.type.startsWith("console.");
    const group = entries.filter(item => item.type.startsWith("console.") === isConsole);
    if (group.length > (isConsole ? 50 : 20)) entries.splice(entries.indexOf(group[0]), 1);
    document.dispatchEvent(new Event(DIAGNOSTIC_CHANGED));
  }
  // 保存失败通常被页面捕获，不能指望 unhandledrejection；扩展失效时 MAIN 仍能留下超时记录。
  document.addEventListener(GATE_HANDSHAKE_FAILURE, event => observe(() => {
    const failure = parseHandshakeFailure((event as CustomEvent).detail);
    if (failure) add({ type: "error", at: Date.now(), message: `omem 握手失败（${failure.stage}）：${failure.error}`.slice(0, MESSAGE_LIMIT) });
  }));

  window.addEventListener("error", (event: Event) => observe(() => {
    const at = Date.now();
    if (event instanceof ErrorEvent) {
      add({ type: "error", at, message: event.message.slice(0, MESSAGE_LIMIT), file: event.filename.slice(0, 4096),
        line: event.lineno, column: event.colno, stack: errorStack(event.error) });
    } else {
      const el = event.target;
      if (!(el instanceof Element)) return;
      const address = el instanceof HTMLImageElement ? el.currentSrc || el.src : el.getAttribute("src") || el.getAttribute("href");
      if (!address) return;
      const file = new URL(address, document.baseURI).href.slice(0, 4096);
      add({ type: "resource", at, message: el.localName + " 加载失败", file });
    }
  }), true); // 资源的 error 事件不冒泡，只能在捕获阶段收到。

  window.addEventListener("unhandledrejection", event => observe(() => {
    const stack = errorStack(event.reason);
    add({ type: "unhandledrejection", at: Date.now(), message: describe(event.reason), stack, ...stackLocation(stack) });
  }));

  let restoreConsole: (() => void) | undefined;
  function setConsoleEnabled(enabled: boolean) {
    if (enabled === Boolean(restoreConsole)) return;
    if (!enabled) {
      restoreConsole?.();
      restoreConsole = undefined;
      return;
    }
    const restorers: Array<() => void> = [];
    const restore = () => restorers.forEach(undo => undo());
    restoreConsole = restore;
    for (const method of ["warn", "error"] as const) {
      const original = console[method];
      function wrapped(this: Console, ...args: unknown[]) {
        const result = Reflect.apply(original, this, args);
        // 页面可能自己再包一层 console。关闭后，旧包装即使还在调用链里也停止记录。
        if (restoreConsole !== restore) return result;
        try {
          const stack = errorStack(new Error())?.split("\n").slice(2).join("\n");
          add({ type: `console.${method}`, at: Date.now(), message: summarize(args), stack, ...stackLocation(stack) });
        } catch { /* 保留原函数的返回值和 this。 */ }
        return result;
      }
      observe(() => {
        console[method] = wrapped;
        restorers.push(() => observe(() => { if (console[method] === wrapped) console[method] = original; }));
      });
    }
  }

  Object.defineProperty(window, "__omemRuntimeBuffer", {
    enumerable: false,
    value: { late, dump: () => JSON.stringify({ late, errors: entries }), setConsoleEnabled }
  });
  document.addEventListener(DIAGNOSTIC_CONSOLE_ON, () => setConsoleEnabled(true));
  document.addEventListener(DIAGNOSTIC_CONSOLE_OFF, () => setConsoleEnabled(false));
  document.dispatchEvent(new Event(DIAGNOSTIC_READY));
}

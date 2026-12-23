import { afterEach, expect, it, vi } from "vitest";
import { installRuntimeBuffer } from "./buffer.ts";
import { loadDiagnosticConsole, saveDiagnosticConsole, DIAGNOSTIC_CONSOLE_STORAGE_KEY } from "../../shared/diagnostics/diagnostic-console.ts";

class SampleNode { nodeName = "BUTTON"; }
class SampleError extends Event {
  message: string;
  filename = "https://sample.test/app.js";
  lineno = 2;
  colno = 3;
  constructor(message: string) { super("error"); this.message = message; }
}

function page() {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("Node", SampleNode);
  vi.stubGlobal("ErrorEvent", SampleError);
  const error = vi.fn(function(this: unknown, ...args: unknown[]): unknown { return this; });
  vi.stubGlobal("console", { warn: vi.fn(), error });
  installRuntimeBuffer(true);
  const api = window.__omemRuntimeBuffer!;
  api.setConsoleEnabled(true);
  return { api, error, errors: () => JSON.parse(api.dump()).errors as { type: string; message: string }[] };
}
afterEach(() => vi.unstubAllGlobals());

it("独立容量和顺序，重复注入保留首次时机，页面枚举不到接口", () => {
  const { api, errors } = page();
  installRuntimeBuffer(false);
  expect(window.__omemRuntimeBuffer).toBe(api);
  expect(Object.keys(window)).not.toContain("__omemRuntimeBuffer");
  expect(JSON.parse(api.dump()).late).toBe(true);
  for (let i = 0; i < 55; i++) {
    console.warn(String(i));
    window.dispatchEvent(new SampleError(String(i)));
  }
  const all = errors();
  for (const [kind, cap] of [["console.warn", 50], ["error", 20]] as const) {
    expect(all.filter(e => e.type === kind).map(e => e.message)).toEqual(Array.from({ length: cap }, (_, i) => String(i + 55 - cap)));
  }
  expect(all.slice(-2).map(e => e.type)).toEqual(["console.warn", "error"]);
});

it("浅层摘要处理循环、getter、DOM 和 Error，原函数保留实参、this、返回值及异常", () => {
  const { api, errors, error } = page();
  const receiver = {};
  const cyclic = { self: {} }; cyclic.self = cyclic;
  const getter = vi.fn(() => { throw Error("getter"); });
  Object.defineProperty(cyclic, "field", { get: getter, enumerable: true });
  const args = [new SampleNode(), new Error("示例错误"), cyclic, "x".repeat(4000)];
  expect(Reflect.apply(console.error, receiver, args)).toBe(receiver);
  expect(error.mock.contexts).toEqual([receiver]);
  expect(error).toHaveBeenCalledWith(...args);
  expect(getter).not.toHaveBeenCalled();
  expect(errors()[0].message).toContain("<button> 示例错误");
  expect(errors()[0].message).toHaveLength(2048);
  vi.spyOn(document, "dispatchEvent").mockImplementation(() => { throw Error("页面事件异常"); });
  expect(Reflect.apply(console.error, receiver, [])).toBe(receiver);
  const thrown = new Error("页面原来的异常");
  error.mockImplementationOnce(() => { throw thrown; });
  expect(() => console.error()).toThrow(thrown);
  api.setConsoleEnabled(false);
  expect(console.error).toBe(error);
});

it("console 开关缺省为关，只有显式 true 才启用，读取不覆盖空键", async () => {
  const settings: Record<string, unknown> = {};
  const set = vi.fn(async (items) => Object.assign(settings, items));
  vi.stubGlobal("chrome", { runtime: {}, storage: { local: { get: async () => settings, set } } });
  expect(await loadDiagnosticConsole()).toBe(false);
  settings[DIAGNOSTIC_CONSOLE_STORAGE_KEY] = { 0: true };
  expect(await loadDiagnosticConsole()).toBe(false);
  expect(set).not.toHaveBeenCalled();
  await saveDiagnosticConsole(true);
  expect(await loadDiagnosticConsole()).toBe(true);
  await saveDiagnosticConsole(false);
  expect(await loadDiagnosticConsole()).toBe(false);
});

it("保存捕获的握手错误仍进报错缓冲，console 关闭也可见，伪造坏事件不入库", () => {
  const { api, errors } = page(); api.setConsoleEnabled(false);
  for (const detail of [null, "not-json", "x".repeat(5001), JSON.stringify({ stage: "execute", error: "伪造" }), JSON.stringify({ stage: "hook-state", error: "x".repeat(2001) })])
    document.dispatchEvent(new CustomEvent("omem:gate-handshake-failure", { detail }));
  expect(errors()).toEqual([]);
  document.dispatchEvent(new CustomEvent("omem:gate-handshake-failure", { detail: JSON.stringify({ stage: "hook-state", error: "omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面", action: "execute" }) }));
  expect(errors()).toEqual([{ type: "error", at: expect.any(Number), message: "omem 握手失败（hook-state）：omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面" }]);
});

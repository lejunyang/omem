import { afterEach, expect, test, vi } from "vitest";
import { chooserCommand } from "./actuator-chooser.ts";
import { invokeActuator } from "./actuator-page.ts";
afterEach(() => vi.unstubAllGlobals());
test.each(["start", "current", "clear"] as const)("MAIN world 没有返回数据时，%s 当作没有选择框", async kind => {
  vi.stubGlobal("chrome", { scripting: { executeScript: async () => [{ result: null }] } });
  expect(await chooserCommand(1, "sandbox", kind === "start" ? { kind, taskId: "task", expiresAt: Date.now() + 1000 } : { kind }))
    .toEqual({ ok: true });
});
test("交文件需要 MAIN world 时说明页面脚本被禁用", async () => {
  vi.stubGlobal("chrome", { scripting: { executeScript: async () => [{ result: null }] } });
  expect(await chooserCommand(1, "sandbox", { kind: "upload", id: "1", files: [] }))
    .toMatchObject({ ok: false, error: expect.stringContaining("页面脚本被禁用") });
});
test("返回的数据格式不对时仍拒绝", async () => {
  vi.stubGlobal("chrome", { scripting: { executeScript: async () => [{ result: { ok: "yes" } }] } });
  await expect(chooserCommand(1, "main", { kind: "current" })).rejects.toThrow("文件选择框返回的数据格式不对");
});
test.each([false, true])("无定位上传扫描容忍 MAIN 没有返回数据或拒绝注入（%s）", async rejected => {
  const execute = vi.fn(async (input: { files?: string[]; world?: string; target: { frameIds?: number[]; documentIds?: string[] }; args?: { kind: string }[] }) => {
    if (input.files?.includes("inject/dom-actuator.js")) return [{ documentId: input.target.frameIds?.[0] === 0 ? "main" : "sandbox" }];
    if (input.target.documentIds?.[0] === "sandbox") {
      if (rejected) throw new Error("No frame with id 2");
      return [{ result: null }];
    }
    if (input.files || input.args?.[0]?.kind === "upload") return [{ result: { ok: true } }];
    return [{ result: { ok: true, chooser: { id: "1", multiple: false, accept: ".txt" }, at: 100 } }];
  });
  vi.stubGlobal("chrome", { scripting: { executeScript: execute }, webNavigation: { getAllFrames: async () => [
    { frameId: 0, parentFrameId: -1, url: "https://shop.example.test/page" },
    { frameId: 2, parentFrameId: 0, url: "https://shop.example.test/sandbox" },
  ] } });
  const reply = await invokeActuator({ id: 1, url: "https://shop.example.test/page" } as chrome.tabs.Tab & { id: number; url: string },
    { kind: "step", taskId: "task", step: { id: "upload", action: "upload", files: [{ ref: "sample" }] }, uploadFiles: [{ name: "sample.txt", type: "text/plain", base64: "YQ==" }] }, ["shop.example.test"]);
  expect(reply.ok).toBe(true);
  expect(execute.mock.calls.at(-1)![0].target.documentIds).toEqual(["main"]);
});
test("目标文档没有选择框适配器时不把 upload 记为成功", async () => {
  vi.stubGlobal("__omemFileChooser", undefined);
  vi.stubGlobal("chrome", { scripting: { executeScript: async (input: { func: (c: { kind: string }) => unknown; args: { kind: string }[] }) => [{ result: input.func(input.args[0]!) }] } });
  expect(await chooserCommand(1, "main", { kind: "upload", id: "1", files: [] }))
    .toMatchObject({ ok: false, error: expect.stringContaining("没有文件选择框") });
});

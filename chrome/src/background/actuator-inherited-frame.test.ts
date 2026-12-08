import { afterEach, expect, test, vi } from "vitest";
import { invokeActuator } from "./actuator-page.ts";
afterEach(() => vi.unstubAllGlobals());
const main = { frameId: 0, parentFrameId: -1, url: "https://shop.example.test/page" };
const tab = { id: 1, url: main.url } as chrome.tabs.Tab & { id: number; url: string };
function fixture(targetUrl: string, children = [{ frameId: 2, parentFrameId: 0, url: "about:blank" }]) {
  const executeScript = vi.fn(async (input: { files?: string[]; target: { frameIds?: number[]; documentIds?: string[] }; args?: { kind: string }[] }) => {
    if (input.files) return [{ documentId: `doc:${input.target.frameIds?.[0]}` }];
    if (input.args?.[0]?.kind === "locate" && input.target.documentIds?.[0] === "doc:0")
      return [{ result: { ok: true, frameTarget: { url: targetUrl, css: "iframe", point: { x: 10, y: 10 } } } }];
    return [{ result: { ok: true } }];
  });
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => [main, ...children] }, scripting: { executeScript } });
  return executeScript;
}
const command = { kind: "step", step: { id: "point", action: "click", point: { x: 20, y: 20 } } } as const;
test.each(["", "invalid url", "about:blank", "about:srcdoc"])("坐标进入继承父站点的框架 %s，按父框架核对", async url => {
  const kind = url === "about:srcdoc" ? url : "about:blank";
  const execute = fixture(url, [{ frameId: 2, parentFrameId: 0, url: kind }, { frameId: 3, parentFrameId: 2, url: kind }]);
  expect(await invokeActuator(tab, command, ["shop.example.test"])).toMatchObject({ ok: true });
  expect(execute.mock.calls.at(-1)![0].target.documentIds).toEqual(["doc:2"]);
});
test("无地址框架不唯一时说明改用元素定位", async () => {
  fixture("", [{ frameId: 2, parentFrameId: 0, url: "about:blank" }, { frameId: 3, parentFrameId: 0, url: "about:srcdoc" }]);
  expect(await invokeActuator(tab, command, ["shop.example.test"])).toMatchObject({ ok: false, reason: "ambiguous", error: expect.stringContaining("没有可核对地址") });
});
test("名单外父框架的空白后代不注入", async () => {
  const execute = fixture("https://outside.example.test/page", [
    { frameId: 2, parentFrameId: 0, url: "https://outside.example.test/page" }, { frameId: 3, parentFrameId: 2, url: "about:blank" },
  ]);
  expect(await invokeActuator(tab, command, ["shop.example.test"])).toMatchObject({ ok: false, reason: "site" });
  expect(execute.mock.calls.filter(([i]) => i.files).map(([i]) => i.target.frameIds)).toEqual([[0]]);
});

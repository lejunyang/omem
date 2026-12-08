import { afterEach, expect, test, vi } from "vitest";
import { chooseFrame, invokeActuator } from "./actuator-page.ts";
const candidate = { role: "button", name: "确认", text: "确认", css: "#save" };
const main = { frameId: 0, documentId: "main", url: "https://shop.example.test/", scopeUrl: "https://shop.example.test/" };
const child = { frameId: 2, documentId: "child", url: "https://frame.example.test/?token=hidden", scopeUrl: "https://frame.example.test/" };
afterEach(() => vi.unstubAllGlobals());
test("跨框架唯一定位、同层级歧义及低优先级 CSS 回退", () => {
  expect(chooseFrame([{ frame: main, reply: { ok: true, rank: 3, candidates: [candidate] } }, { frame: child, reply: { ok: true, rank: 0, candidates: [candidate] } }]).frame).toBe(child);
  const result = chooseFrame([main, child].map(frame => ({ frame, reply: { ok: true, rank: 0, candidates: [candidate] } })));
  expect(result.ambiguous).toBe(true);
  expect(result.candidates[0]!.frame).toBeUndefined();
  expect(result.candidates[1]!.frame).not.toContain("hidden");
});
test("名单外框架不注入；唯一子框架按注入得到的 documentId 执行", async () => {
  const executeScript = vi.fn(async (input: chrome.scripting.ScriptInjection<unknown[], unknown>) => {
    if ("files" in input) return [{ documentId: input.target.frameIds?.[0] === 0 ? "main" : "child" }];
    if ((("args" in input ? input.args?.[0] : undefined) as { kind: string }).kind === "locate") return [{ result: input.target.documentIds?.[0] === "child" ? { ok: true, rank: 3, candidates: [candidate] } : { ok: false, reason: "missing" } }];
    return [{ result: { ok: true } }];
  });
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => [main, child, { frameId: 3, url: "https://outside.example.test/" }] }, scripting: { executeScript } });
  expect(await invokeActuator({ id: 1, url: main.url } as chrome.tabs.Tab & { id: number; url: string }, { kind: "step", step: { id: "s", action: "click", locator: { css: "#save" } } }, ["shop.example.test", "frame.example.test"])).toMatchObject({ ok: true });
  expect(executeScript.mock.calls.filter(([i]) => "files" in i).map(([i]) => i.target.frameIds)).toEqual([[0], [2]]);
  expect(executeScript.mock.calls.at(-1)![0].target.documentIds).toEqual(["child"]);
});

test("存在名单外框架仍允许延迟元素重找，回包保留主机线索", async () => {
  const executeScript = vi.fn(async (input: { files?: string[] }) => input.files ? [{ documentId: "main" }] : [{ result: { ok: false, reason: "missing" } }]);
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => [main, { frameId: 2, url: "https://outside.example.test/" }] }, scripting: { executeScript } });
  expect(await invokeActuator({ id: 1, url: main.url } as chrome.tabs.Tab & { id: number; url: string }, { kind: "step", step: { id: "late", action: "click", locator: { css: "#late" } } }, ["shop.example.test"]))
    .toMatchObject({ ok: false, reason: "missing", outsideFrames: ["outside.example.test"] });
  expect(executeScript.mock.calls.filter(([input]) => input.files)).toHaveLength(1);
});

const tab = { id: 1, url: main.url } as chrome.tabs.Tab & { id: number; url: string };
const clickStep = { kind: "step", step: { id: "main-click", action: "click", locator: { css: "#save" } } } as const;
test.each(["rejected", "error-page"])("子框架 %s 时主页面继续执行，回包记下原因", async mode => {
  const executeScript = vi.fn(async (input: { files?: string[]; target: { frameIds?: number[]; documentIds?: string[] } }) => {
    if (input.files) {
      if (input.target.frameIds?.[0] === 2) throw new Error("Frame with ID 2 is showing error page");
      return [{ documentId: "main" }];
    }
    return [{ result: { ok: true, rank: 3, candidates: [candidate] } }];
  });
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => [main, { ...child, errorOccurred: mode === "error-page" }] }, scripting: { executeScript } });
  const result = await invokeActuator(tab, clickStep, ["shop.example.test", "frame.example.test"]);
  expect(result.ok).toBe(true);
  expect(result.message).toContain("frame.example.test");
  expect(result.message).toContain(mode === "error-page" ? "框架加载失败" : "showing error page");
  expect(result.message).not.toContain("hidden");
  expect(executeScript.mock.calls.at(-1)![0].target.documentIds).toEqual(["main"]);
});
test("主框架注入失败仍停止，并说明框架地址", async () => {
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => [main] }, scripting: { executeScript: async () => { throw new Error("showing error page"); } } });
  await expect(invokeActuator(tab, clickStep, ["shop.example.test"])).rejects.toThrow("主框架注入失败：https://shop.example.test/");
});

test.each([0, 1, 2])("坐标框架匹配数量 %s 分别报告变化、执行与歧义", async count => {
  const frames = [main, ...Array.from({ length: count }, (_, i) => ({ frameId: i + 1, parentFrameId: 0, url: "https://shop.example.test/final" }))];
  const executeScript = vi.fn(async (input: { files?: string[]; target: { frameIds?: number[]; documentIds?: string[] }; args?: { kind: string }[] }) => {
    if (input.files) return [{ documentId: input.target.frameIds?.[0] === 0 ? "main" : "child" }];
    if (input.args?.[0]?.kind === "locate" && input.target.documentIds?.[0] === "main")
      return [{ result: { ok: true, frameTarget: { url: "https://shop.example.test/final", css: "iframe", point: { x: 10, y: 10 } } } }];
    return [{ result: { ok: true } }];
  });
  vi.stubGlobal("chrome", { webNavigation: { getAllFrames: async () => frames }, scripting: { executeScript } });
  const reply = await invokeActuator(tab, { kind: "step", step: { id: "point", action: "click", point: { x: 20, y: 20 } } }, ["shop.example.test"]);
  expect(reply.ok).toBe(count === 1);
  if (count === 0) { expect(reply.reason).toBe("navigation"); expect(reply.error).toContain("已变化"); }
  if (count === 2) { expect(reply.reason).toBe("ambiguous"); expect(reply.error).toContain("多个文档"); }
});

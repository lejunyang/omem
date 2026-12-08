import { afterEach, expect, test, vi } from "vitest";
import { chooseFrame, invokeActuator } from "./actuator-page.ts";
const candidate = { role: "button", name: "确认", text: "确认", css: "#save" };
const main = { frameId: 0, documentId: "main", url: "https://shop.example.test/" };
const child = { frameId: 2, documentId: "child", url: "https://frame.example.test/?token=hidden" };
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

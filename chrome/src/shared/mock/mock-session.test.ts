import { expect, test, vi } from "vitest";
import { createMockTabStore } from "../../background/mock/mock-tab-store.ts";
import { emptyChoices, readProjectRuntime, readReproduction, reproductionLink, reproductionParam } from "./mock-session.ts";

test("复现只接受同一服务器中可读的集，链接不携带请求值", () => {
  const combo = { enabled: true, setIds: ["one"], selections: { one: { ...emptyChoices(), scene: "empty" } } };
  const url = new URL(reproductionLink("https://example.test/a?q=b#row", "server", { ...combo, remembered: "secret" } as typeof combo));
  const raw = url.searchParams.get(reproductionParam)!;
  expect(raw).not.toContain("secret");
  expect(url.hash).toBe("#row");
  expect(readReproduction(raw, "server", ["one"])).toEqual(combo);
  expect(() => readReproduction(raw, "server", [])).toThrow();
  expect(() => readReproduction(raw, "other", ["one"])).toThrow();
  expect(() => readReproduction(raw.replace('"empty"', '{}'), "server", ["one"])).toThrow();
});

test("项目的 ready 事件只收固定形状的短 JSON", () => {
  const ready = { protocol: "1", runtime: "demo", version: "1.0", enabled: false };
  expect(readProjectRuntime(JSON.stringify(ready))).toEqual(ready);
  for (const bad of [ready, "null", JSON.stringify({ ...ready, action: "run" }), JSON.stringify({ ...ready, runtime: "x".repeat(129) })]) {
    expect(readProjectRuntime(bad)).toBeNull();
  }
});

test("刷新保留状态，同站点只继承组合，关页和停用继承分别清理", async () => {
  vi.stubGlobal("chrome", { runtime: {} });
  const data: Record<string, unknown> = {};
  const store = createMockTabStore({
    get: async (keys: string[]) => Object.fromEntries(keys.filter(k => k in data).map(k => [k, structuredClone(data[k])])),
    set: async (items: object) => Object.assign(data, structuredClone(items)),
    remove: async (key: string) => { delete data[key]; },
  } as unknown as chrome.storage.StorageArea);
  try {
    const original = await store.load(1, "site", "owner");
    expect(data).toEqual({});
    original.setIds = ["one"];
    original.sampling = true;
    original.remembered = { one: { name: "demo" } };
    await store.save(1, original, true);
    expect(await store.load(1, "site", "owner")).toEqual(original);
    expect(await store.load(2, "site", "owner")).toMatchObject({ setIds: ["one"], sampling: false, remembered: {} });
    expect((await store.load(1, "site", "other")).setIds).toEqual([]);
    // 更新前留下的试用只有 id 和 content，保留原组合，允许用户重新打开提议。
    const oldTab = { ...original, preview: { id: "trial", content: {} } };
    data["omem.mock.tab.1"] = oldTab;
    expect(await store.load(1, "site", "owner")).toEqual(original);
    expect(data["omem.mock.tab.1"]).toBe(oldTab);
    original.inherit = false;
    await store.save(1, original, true);
    await store.remove(1);
    expect(await store.load(1, "site", "owner")).toMatchObject({ inherit: false, setIds: [], sampling: false });
  } finally { vi.unstubAllGlobals(); }
});

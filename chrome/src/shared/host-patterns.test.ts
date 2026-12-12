import { describe, expect, it } from "vitest";
import { addAssistantSite, ASSISTANT_SITES_STORAGE_KEY, loadAssistantSites, normalizeAssistantSites, saveAssistantSites } from "./bridge/assistant-sites";
import type { StorageAreaLike } from "./extension-storage";
import { DEFAULT_HERE_SETTINGS, HERE_SETTINGS_STORAGE_KEY, loadHereSettings, normalizeHereSettings, saveHereSettings } from "./here/here-settings";
import { checkHostPattern, hostMatches, normalizeHostPatterns } from "./host-patterns";

function memoryArea(initial: Record<string, unknown> = {}): StorageAreaLike & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys as string]).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items) => void Object.assign(data, items)
  } as StorageAreaLike & { data: Record<string, unknown> };
}

describe("主机模式", () => {
  it("只收主机：规范成小写，可带 *. 前缀和端口", () => {
    expect(checkHostPattern("  *.Example.TEST ")).toEqual({ ok: true, pattern: "*.example.test" });
    expect(checkHostPattern("localhost:5173")).toEqual({ ok: true, pattern: "localhost:5173" });
    expect(checkHostPattern("127.0.0.1")).toEqual({ ok: true, pattern: "127.0.0.1" });
    expect(checkHostPattern("示例.test")).toMatchObject({ ok: true, pattern: "xn--fsq092h.test" });
  });

  it("协议、路径、中间的星号、太宽的星号都不收，并说明原因", () => {
    expect(checkHostPattern("https://shop.example.test")).toMatchObject({ ok: false, error: expect.stringContaining("协议") });
    expect(checkHostPattern("shop.example.test/admin/*")).toMatchObject({ ok: false, error: expect.stringContaining("路径") });
    expect(checkHostPattern("shop.*.test")).toMatchObject({ ok: false, error: expect.stringContaining("星号") });
    expect(checkHostPattern("*.test")).toMatchObject({ ok: false, error: expect.stringContaining("两段") });
    expect(checkHostPattern("*")).toMatchObject({ ok: false });
    expect(checkHostPattern("")).toMatchObject({ ok: false });
    expect(checkHostPattern("a b.test")).toMatchObject({ ok: false });
  });

  it("*. 同时匹配域名本身和子域名；端口要对得上；不是网页不匹配", () => {
    expect(hostMatches("*.example.test", "https://example.test/a")).toBe(true);
    expect(hostMatches("*.example.test", "https://a.b.example.test/")).toBe(true);
    expect(hostMatches("*.example.test", "https://badexample.test/")).toBe(false);
    expect(hostMatches("shop.example.test", "https://a.shop.example.test/")).toBe(false);
    expect(hostMatches("localhost:5173", "http://localhost:5173/x")).toBe(true);
    expect(hostMatches("localhost:5173", "http://localhost:8080/x")).toBe(false);
    expect(hostMatches("localhost", "http://localhost:8080/x")).toBe(true);
    expect(hostMatches("example.test:443", "https://example.test/")).toBe(true);
    expect(hostMatches("example.test", "chrome://extensions")).toBe(false);
  });

  it("名单认数字键对象，丢掉不合格的和重复的", () => {
    expect(normalizeHostPatterns({ "0": "*.Example.test", "1": "*.example.test", "2": "https://x.test", "3": 5, x: "skip.test" })).toEqual(["*.example.test"]);
    expect(normalizeHostPatterns(undefined)).toEqual([]);
  });
});

describe("允许助手使用的站点（omem.assistant.sites）", () => {
  it("没存过读出空名单，也不回写", async () => {
    const area = memoryArea();
    expect(await loadAssistantSites(area, {})).toEqual([]);
    expect(ASSISTANT_SITES_STORAGE_KEY in area.data).toBe(false);
  });

  it("数字键对象读成列表；存的时候写成普通数组", async () => {
    const area = memoryArea({ [ASSISTANT_SITES_STORAGE_KEY]: { "0": "*.example.test", "1": "admin.example.test" } });
    const sites = await loadAssistantSites(area, {});
    expect(sites).toEqual(["*.example.test", "admin.example.test"]);
    await saveAssistantSites(area, [...sites, "*.example.test"], {});
    expect(area.data[ASSISTANT_SITES_STORAGE_KEY]).toEqual(["*.example.test", "admin.example.test"]);
    expect(normalizeAssistantSites("*.example.test")).toEqual([]);
  });

  it("加一条：校验、规范化，重复的不加", () => {
    expect(addAssistantSite([], "Shop.Example.test")).toMatchObject({ ok: true, sites: ["shop.example.test"] });
    expect(addAssistantSite(["shop.example.test"], "shop.example.test")).toMatchObject({ ok: false, error: expect.stringContaining("已经在名单里") });
    expect(addAssistantSite([], "shop.example.test/a")).toMatchObject({ ok: false });
  });
});

describe("「这一页」的设置（omem.here.settings）", () => {
  it("没存过用默认值（侧边栏关着不查、搜索页不查），不回写", async () => {
    const area = memoryArea();
    expect(await loadHereSettings(area, {})).toEqual(DEFAULT_HERE_SETTINGS);
    expect(HERE_SETTINGS_STORAGE_KEY in area.data).toBe(false);
  });

  it("缺的项和类型不对的项用默认值；排除名单认数字键对象", () => {
    expect(normalizeHereSettings({ background: true })).toEqual({ background: true, excluded: [], skipSearch: true, allowAll: false, allowed: [] });
    expect(normalizeHereSettings({ background: "yes", skipSearch: false, excluded: { "0": "*.Example.test", "1": "bad/path" } })).toEqual({ background: false, excluded: ["*.example.test"], skipSearch: false, allowAll: false, allowed: [] });
    // 同意的两项：allowAll 只认布尔，allowed 和排除名单同一个 normalizer（认数字键对象、丢掉不合格的、去重）
    expect(normalizeHereSettings({ allowAll: "true", allowed: { "0": "Shop.Example.com", "1": "https://x.test", "2": "shop.example.com" } })).toMatchObject({ allowAll: false, allowed: ["shop.example.com"] });
    expect(normalizeHereSettings({ allowAll: true, allowed: ["127.0.0.1:5173"] })).toMatchObject({ allowAll: true, allowed: ["127.0.0.1:5173"] });
    expect(normalizeHereSettings([])).toEqual(DEFAULT_HERE_SETTINGS);
  });

  it("整份写入：只改一项时别的项保持", async () => {
    const area = memoryArea({ [HERE_SETTINGS_STORAGE_KEY]: { background: false, excluded: ["*.example.test"], skipSearch: false, allowed: ["shop.example.com"] } });
    const settings = await loadHereSettings(area, {});
    await saveHereSettings(area, { ...settings, background: true }, {});
    expect(area.data[HERE_SETTINGS_STORAGE_KEY]).toEqual({ background: true, excluded: ["*.example.test"], skipSearch: false, allowAll: false, allowed: ["shop.example.com"] });
  });
});

import { describe, expect, it } from "vitest";
import type { StorageAreaLike } from "../extension-storage";
import { applyHereConsent, DEFAULT_HERE_SETTINGS, HERE_SETTINGS_STORAGE_KEY, recordHereConsent, sitePatternOf } from "./here-settings";

// 侧边栏「这一页」询问上的三个动作写进 omem.here.settings 的结果（设置的 normalizer 在 host-patterns.test.ts）。

function memoryArea(initial: Record<string, unknown> = {}): StorageAreaLike & { data: Record<string, unknown> } {
  const data = { ...initial };
  return {
    data,
    get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys as string]).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items) => void Object.assign(data, items)
  } as StorageAreaLike & { data: Record<string, unknown> };
}

describe("要问的站点", () => {
  it("主机加非默认端口，不带通配、不带路径；非 http(s) 没有站点", () => {
    expect(sitePatternOf("https://Shop.Example.com/orders?id=1#x")).toBe("shop.example.com");
    expect(sitePatternOf("https://shop.example.com:443/a")).toBe("shop.example.com");
    expect(sitePatternOf("http://127.0.0.1:5173/e2e/a.html")).toBe("127.0.0.1:5173");
    expect(sitePatternOf("chrome://extensions")).toBeNull();
    expect(sitePatternOf("不是地址")).toBeNull();
  });
});

describe("询问上的三个动作", () => {
  it("这个站点可以：加进同意的名单，已在名单里不重复", () => {
    const once = applyHereConsent(DEFAULT_HERE_SETTINGS, "site", "shop.example.com");
    expect(once).toEqual({ ...DEFAULT_HERE_SETTINGS, allowed: ["shop.example.com"] });
    expect(applyHereConsent(once, "site", "Shop.Example.com")).toEqual(once);
  });

  it("所有网站都可以：只打开 allowAll，名单留着", () => {
    const before = { ...DEFAULT_HERE_SETTINGS, allowed: ["shop.example.com"] };
    expect(applyHereConsent(before, "all", "other.example.com")).toEqual({ ...before, allowAll: true });
  });

  it("这个站点不查：加进排除名单，从同意的名单里去掉同一条", () => {
    const before = { ...DEFAULT_HERE_SETTINGS, allowed: ["shop.example.com", "a.example.com"], excluded: ["b.example.com"] };
    expect(applyHereConsent(before, "never", "shop.example.com")).toEqual({ ...before, allowed: ["a.example.com"], excluded: ["b.example.com", "shop.example.com"] });
  });

  it("站点不合格时不改", () => {
    expect(applyHereConsent(DEFAULT_HERE_SETTINGS, "site", "https://x.test/a")).toBe(DEFAULT_HERE_SETTINGS);
  });

  it("写之前读最新的一份：别处刚改过的项不被覆盖", async () => {
    const area = memoryArea({ [HERE_SETTINGS_STORAGE_KEY]: { background: true, excluded: ["b.example.com"], skipSearch: false } });
    await recordHereConsent(area, "site", "shop.example.com", {});
    expect(area.data[HERE_SETTINGS_STORAGE_KEY]).toEqual({ background: true, excluded: ["b.example.com"], skipSearch: false, allowAll: false, allowed: ["shop.example.com"] });
    await recordHereConsent(area, "all", "shop.example.com", {});
    expect(area.data[HERE_SETTINGS_STORAGE_KEY]).toMatchObject({ allowAll: true, allowed: ["shop.example.com"] });
  });
});

import { describe, expect, test } from "vitest";
import { createUserStateProfile } from "../shared/user-state/user-state-profiles";
import { groupProfilesBySite, savedOn, sitePatternFor, storedKeyRows } from "./login-state-view";

const profile = (id: string, patterns: string[]) => createUserStateProfile({ id, name: id, matchPatterns: patterns, now: 1 });

describe("DevTools 登录态页的纯函数", () => {
  test("存了什么只给长度，sessionStorage 各标签页合成一行", () => {
    const item = profile("a", ["https://shop.example.test/*"]);
    item.cookieJar = [{ name: "sid", value: "x".repeat(64), domain: ".example.test", path: "/", secure: true, httpOnly: true }];
    item.storageByScope = {
      s: {
        scope: { origin: "https://shop.example.test", topLevelSite: "https://example.test", frameUrl: "https://shop.example.test/" },
        localStorage: { token: "y".repeat(12) },
        sessionStorageByTab: { "1": { step: "ab" }, "2": { step: "abcd" } }
      }
    };
    expect(storedKeyRows(item)).toEqual([
      { name: "sid", kind: "cookie", httpOnly: true, length: 64, where: ".example.test" },
      { name: "token", kind: "localStorage", httpOnly: false, length: 12, where: "https://shop.example.test" },
      { name: "step", kind: "sessionStorage", httpOnly: false, length: 4, where: "https://shop.example.test" }
    ]);
    expect(JSON.stringify(storedKeyRows(item))).not.toContain("yyyy");
  });

  test("按第一个站点分组，没有站点的放最后", () => {
    const groups = groupProfilesBySite([profile("a", ["*.example.test"]), profile("b", []), profile("c", ["*.example.test"]), profile("d", ["https://console.example.test/*"])]);
    expect(groups.map((group) => [group.site, group.profiles.map((item) => item.id)])).toEqual([
      ["*.example.test", ["a", "c"]],
      ["https://console.example.test/*", ["d"]],
      ["还没有站点", ["b"]]
    ]);
  });

  test("从被检查页面推站点规则", () => {
    expect(sitePatternFor("https://shop.example.test/admin?x=1")).toBe("https://shop.example.test/*");
    expect(sitePatternFor("http://127.0.0.1:5173/a")).toBe("http://127.0.0.1:5173/*");
    expect(sitePatternFor("chrome://extensions")).toBeNull();
    expect(sitePatternFor("not a url")).toBeNull();
    expect(sitePatternFor(undefined)).toBeNull();
  });

  test("存于哪天", () => {
    const now = new Date(2026, 10, 29, 12).getTime();
    expect(savedOn(new Date(2026, 10, 29, 8).getTime(), now)).toBe("存于今天");
    expect(savedOn(new Date(2026, 10, 26).getTime(), now)).toBe("存于 11 月 26 日");
    expect(savedOn(new Date(2025, 0, 2).getTime(), now)).toBe("存于 2025 年 1 月 2 日");
  });
});

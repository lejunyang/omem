import { describe, expect, it } from "vitest";
import {
  cachedPageContext,
  displayPageUrl,
  isSearchResultPage,
  normalizePageContext,
  normalizePageContextCache,
  PAGE_CONTEXT_CACHE_MAX,
  PAGE_CONTEXT_TTL_MS,
  pageContextBadgeText,
  pageContextCounts,
  pageContextHash,
  pageContextSkip,
  pageContextUrl,
  storePageContext
} from "./page-context";

describe("「这一页」的地址规范化", () => {
  it("去掉追踪参数、排序查询参数、去掉末尾斜杠，主机小写", () => {
    expect(pageContextUrl("https://Shop.Example.test/admin/refunds/?utm_source=a&b=2&a=1&spm=x&FROM=y")).toBe("https://shop.example.test/admin/refunds?a=1&b=2");
    expect(pageContextUrl("https://shop.example.test")).toBe("https://shop.example.test/");
  });

  it("密钥参数遮掉、账号密码去掉、普通片段去掉，前端路由留下", () => {
    expect(pageContextUrl("https://u:p@a.example.test/cb?token=t&page=2#top")).toBe("https://a.example.test/cb?page=2&token=%5BREDACTED%5D");
    expect(pageContextUrl("https://a.example.test/app/#/orders/7/?access_token=t")).toBe("https://a.example.test/app#/orders/7");
  });

  it("同一页的两种写法得到同一个键", () => {
    expect(pageContextUrl("https://a.example.test/x/?b=1&a=2&utm_medium=m")).toBe(pageContextUrl("https://a.example.test/x?a=2&b=1"));
  });

  it("不是 http(s) 的、写不对的没有键", () => {
    expect(pageContextUrl("chrome://extensions")).toBeNull();
    expect(pageContextUrl("chrome-extension://abc/sidepanel.html")).toBeNull();
    expect(pageContextUrl("file:///tmp/a.html")).toBeNull();
    expect(pageContextUrl("不是地址")).toBeNull();
    expect(pageContextUrl(undefined)).toBeNull();
  });

  it("显示用的地址不带协议，也看不到密钥", () => {
    expect(displayPageUrl("https://shop.example.test/admin/refunds?token=abc")).toBe("shop.example.test/admin/refunds?token=%5BREDACTED%5D");
    expect(displayPageUrl("https://shop.example.test/")).toBe("shop.example.test");
    expect(displayPageUrl("chrome://extensions")).toBe("chrome://extensions");
  });
});

describe("该不该查", () => {
  // 同意之外的用例都按“已对所有网站同意”算；同意本身在最后一个用例
  const base = { url: "https://shop.example.test/a", sidepanelOpen: true, connected: true, settings: { allowAll: true } };
  it("侧边栏开着、是网页、不是无痕、连上了才查", () => {
    expect(pageContextSkip(base)).toBeNull();
    expect(pageContextSkip({ ...base, sidepanelOpen: false })).toBe("closed");
    expect(pageContextSkip({ ...base, url: "chrome://newtab" })).toBe("not-web");
    expect(pageContextSkip({ ...base, incognito: true })).toBe("incognito");
    expect(pageContextSkip({ ...base, connected: false })).toBe("offline");
    expect(pageContextSkip({ ...base, url: `https://shop.example.test/${"a".repeat(2100)}` })).toBe("too-long");
  });

  it("开了“侧边栏关着也查”时侧边栏关着也查；排除的站点、搜索结果页不查（搜索页那一项可关）", () => {
    expect(pageContextSkip({ ...base, sidepanelOpen: false, settings: { background: true, allowAll: true } })).toBeNull();
    expect(pageContextSkip({ ...base, settings: { excluded: ["*.example.test"], allowAll: true } })).toBe("excluded");
    const search = { ...base, url: "https://www.google.com/search?q=refund" };
    expect(pageContextSkip(search)).toBe("search");
    expect(pageContextSkip({ ...search, settings: { skipSearch: false, allowAll: true } })).toBeNull();
    // 排除的站点先于没连上：没连上时也不让地址出现在“要查的”里
    expect(pageContextSkip({ ...base, connected: false, settings: { excluded: ["shop.example.test"] } })).toBe("excluded");
  });

  it("没同意过的站点不查（consent）：放在原有原因之后，排除赢过同意，侧边栏关着也查同样要同意", () => {
    const fresh = { url: "https://shop.example.test/a", sidepanelOpen: true, connected: true };
    expect(pageContextSkip(fresh)).toBe("consent");
    expect(pageContextSkip({ ...fresh, settings: { allowed: ["shop.example.test"] } })).toBeNull();
    expect(pageContextSkip({ ...fresh, settings: { allowed: ["*.example.test"] } })).toBeNull();
    expect(pageContextSkip({ ...fresh, settings: { allowed: ["other.example.test"] } })).toBe("consent");
    // 原有的原因在前：没连上、搜索页、无痕、不是网页时不问
    expect(pageContextSkip({ ...fresh, connected: false })).toBe("offline");
    expect(pageContextSkip({ ...fresh, url: "https://www.bing.com/search?q=a" })).toBe("search");
    expect(pageContextSkip({ ...fresh, incognito: true })).toBe("incognito");
    expect(pageContextSkip({ ...fresh, url: "chrome://newtab" })).toBe("not-web");
    // 排除永远赢过同意
    expect(pageContextSkip({ ...fresh, settings: { allowAll: true, excluded: ["shop.example.test"] } })).toBe("excluded");
    expect(pageContextSkip({ ...fresh, settings: { allowed: ["shop.example.test"], excluded: ["shop.example.test"] } })).toBe("excluded");
    // 侧边栏关着也查：没同意的站点同样不查
    expect(pageContextSkip({ ...fresh, sidepanelOpen: false, settings: { background: true } })).toBe("consent");
    expect(pageContextSkip({ ...fresh, sidepanelOpen: false, settings: { background: true, allowed: ["shop.example.test"] } })).toBeNull();
  });

  it("认得几家搜索引擎的结果页，首页和别的页不算", () => {
    expect(isSearchResultPage("https://www.google.com/search?q=a")).toBe(true);
    expect(isSearchResultPage("https://www.google.co.jp/search?q=a")).toBe(true);
    expect(isSearchResultPage("https://www.bing.com/search?q=a&form=x")).toBe(true);
    expect(isSearchResultPage("https://www.baidu.com/s?wd=a")).toBe(true);
    expect(isSearchResultPage("https://duckduckgo.com/?q=a")).toBe(true);
    expect(isSearchResultPage("https://www.google.com/")).toBe(false);
    expect(isSearchResultPage("https://www.google.com/maps?q=a")).toBe(false);
    expect(isSearchResultPage("https://shop.example.test/search?q=a")).toBe(false);
    expect(isSearchResultPage("not a url")).toBe(false);
  });
});

const sample = {
  groups: [
    { id: "url-sources", total: 1, items: [{ type: "source", id: "s-1", ref: "src:s-1", title: "退款操作说明", kind: "web", spaceId: "project-a", updatedAt: "2026-11-29T00:00:00Z" }] },
    { id: "site-sources", total: 3, items: [{ type: "source", id: "s-2", title: "订单说明", kind: "note", spaceId: "project-a", updatedAt: "2026-11-28T00:00:00Z" }] },
    { id: "wiki", total: 1, items: [{ type: "page", id: "project-a/refund/guide", slug: "refund/guide", title: "退款指南", spaceId: "project-a" }] },
    { id: "related", total: 2, items: [{ type: "memory", id: "m-1", ref: "mem:m-1", title: "退款约定", spaceId: "project-a", snippet: "退款前核对订单状态。" }] },
    { id: "actions", total: 1, items: [{ type: "action", id: "a-1" }] },
    { id: "skills", total: 2, items: [{ type: "skill", name: "refund-guide", description: "查询订单并核对退款状态。" }, { type: "skill" }] }
  ]
};

describe("接口返回", () => {
  it("只留认得的组和条目，不认识的组（以后加的）忽略", () => {
    const result = normalizePageContext(sample);
    expect(result.groups.map((group) => group.id)).toEqual(["url-sources", "site-sources", "wiki", "related", "skills"]);
    expect(result.groups[4].items).toHaveLength(1);
  });

  it("数字键对象也认；空的组和坏数据丢掉", () => {
    expect(normalizePageContext({ groups: { 0: sample.groups[0] } }).groups).toHaveLength(1);
    expect(normalizePageContext({ groups: [{ id: "wiki", total: 2, items: [] }] }).groups).toEqual([]);
    expect(normalizePageContext(null).groups).toEqual([]);
  });

  it("计数：材料是两组合计，0 的不写；只有相近的时写相近", () => {
    expect(pageContextCounts(normalizePageContext(sample))).toEqual([
      { n: 4, label: "材料" },
      { n: 1, label: "Wiki" },
      { n: 2, label: "技能" }
    ]);
    expect(pageContextCounts(normalizePageContext({ groups: [sample.groups[3]] }))).toEqual([{ n: 2, label: "相近" }]);
    expect(pageContextCounts(normalizePageContext({ groups: [] }))).toEqual([]);
  });

  it("每类条目链到 omem 网页上对应的地方", () => {
    const [url, , wiki, related, skills] = normalizePageContext(sample).groups;
    expect(pageContextHash(url.items[0])).toBe("/sources/s-1");
    expect(pageContextHash(wiki.items[0])).toBe("/wiki/project-a/refund/guide");
    expect(pageContextHash({ type: "page", id: "x", slug: "退款/第 2 步", title: "", spaceId: "项目 A" })).toBe("/wiki/%E9%A1%B9%E7%9B%AE%20A/%E9%80%80%E6%AC%BE/%E7%AC%AC%202%20%E6%AD%A5");
    expect(pageContextHash(related.items[0])).toBe("/memory");
    expect(pageContextHash(skills.items[0])).toBe("/agents?tab=skills&name=refund-guide");
  });

  it("盯住任务一组：认得，链到规则页；不算进那一行的计数（盯住的数以本地为准）", () => {
    const result = normalizePageContext({
      groups: [
        ...sample.groups,
        { id: "watches", total: 2, items: [{ type: "watch", id: "w-1", title: "订单状态", label: "订单状态", state: "ok", paused: false, ruleId: "rule 1", lastChangedAt: "2026-11-29T12:00:00.000Z" }, { type: "watch" }, { type: "watch", id: "w-2", title: "退款", locator: { css: "#refunds", role: "table", name: "退款", heading: "退款列表" }, url: "https://shop.example.test/refunds", condition: " 出现失败就叫我 ", intervalMinutes: 20, state: "rule_stopped", paused: true, ruleId: "rule-2" }] }
      ]
    });
    const watches = result.groups.find((group) => group.id === "watches")!;
    expect(watches.items).toEqual([
      { type: "watch", id: "w-1", title: "订单状态", state: "ok", paused: false, ruleId: "rule 1", lastChangedAt: "2026-11-29T12:00:00.000Z" },
      { type: "watch", id: "w-2", title: "退款", state: "rule_stopped", paused: true, ruleId: "rule-2", locator: { css: "#refunds", role: "table", name: "退款", heading: "退款列表" }, url: "https://shop.example.test/refunds", condition: "出现失败就叫我", intervalMinutes: 20 }
    ]);
    expect(pageContextHash(watches.items[0])).toBe("/rules?id=rule%201");
    expect(pageContextCounts(result)).toEqual([
      { n: 4, label: "材料" },
      { n: 1, label: "Wiki" },
      { n: 2, label: "技能" }
    ]);
  });
});

describe("缓存", () => {
  const result = normalizePageContext(sample);
  it("15 分钟内用缓存，过期就重查", () => {
    const entries = storePageContext([], "c1 https://a.example.test/", result, 1000);
    expect(cachedPageContext(entries, "c1 https://a.example.test/", 1000 + PAGE_CONTEXT_TTL_MS - 1)).toEqual(result);
    expect(cachedPageContext(entries, "c1 https://a.example.test/", 1000 + PAGE_CONTEXT_TTL_MS)).toBeNull();
    expect(cachedPageContext(entries, "c2 https://a.example.test/", 1000)).toBeNull();
  });

  it("同一个键换新的放最前，最多留 200 个，过期的顺手去掉", () => {
    let entries = storePageContext([], "old", result, 0);
    for (let index = 0; index < PAGE_CONTEXT_CACHE_MAX + 5; index++) entries = storePageContext(entries, `k${index}`, result, PAGE_CONTEXT_TTL_MS + index);
    expect(entries).toHaveLength(PAGE_CONTEXT_CACHE_MAX);
    expect(entries.some((entry) => entry.key === "old")).toBe(false);
    entries = storePageContext(entries, "k10", result, PAGE_CONTEXT_TTL_MS + 500);
    expect(entries[0].key).toBe("k10");
    expect(entries.filter((entry) => entry.key === "k10")).toHaveLength(1);
  });

  it("读 storage：数字键对象认，坏条目丢掉，空的不报错", () => {
    const stored = { 0: { key: "a", at: 1, result: sample }, 1: { key: 2 }, 2: null };
    expect(normalizePageContextCache(stored)).toHaveLength(1);
    expect(normalizePageContextCache(undefined)).toEqual([]);
  });
});

describe("工具栏图标上的数", () => {
  it("材料、Wiki、技能合计；没有内容是空字符串", () => {
    const result = normalizePageContext({ groups: [
      { id: "url-sources", total: 2, items: [{ type: "source", id: "a", title: "a" }] },
      { id: "skills", total: 1, items: [{ type: "skill", name: "s", description: "" }] }
    ] });
    expect(pageContextBadgeText(result)).toBe("3");
    expect(pageContextBadgeText({ groups: [] })).toBe("");
    expect(pageContextBadgeText(null)).toBe("");
    expect(pageContextBadgeText(normalizePageContext({ groups: [{ id: "wiki", total: 5000, items: [{ type: "page", id: "p", slug: "p" }] }] }))).toBe("999+");
  });
});

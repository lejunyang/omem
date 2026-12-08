import { afterEach, expect, test, vi } from "vitest";
import { dropTaskSites, grantTaskSite, loadTaskSites, sitePatternFor, taskSiteGrants } from "./task-sites.ts";

afterEach(() => { vi.unstubAllGlobals(); });

test("站点提问的主机模式：保留端口，拒绝带账号密码和非网页地址", () => {
  expect(sitePatternFor("https://Partner.Example.test/a?b=1")).toBe("partner.example.test");
  expect(sitePatternFor("http://admin.example.test:8080/")).toBe("admin.example.test:8080");
  expect(sitePatternFor("https://user:pw@example.test/")).toBeUndefined();
  expect(sitePatternFor("chrome://settings")).toBeUndefined();
  expect(sitePatternFor("不是地址")).toBeUndefined();
});

test("只这一次的放行只算这个任务，结束后清掉，不写进名单", async () => {
  const set = vi.fn();
  vi.stubGlobal("chrome", { runtime: {}, storage: { local: { get: async () => ({ "omem.assistant.sites": ["example.test"] }), set } } });
  grantTaskSite("a", "partner.example.test");
  expect(await loadTaskSites("a")).toEqual(["example.test", "partner.example.test"]);
  expect(await loadTaskSites("b")).toEqual(["example.test"]);
  expect(await loadTaskSites()).toEqual(["example.test"]);
  dropTaskSites("a");
  expect(taskSiteGrants("a")).toEqual([]);
  expect(set).not.toHaveBeenCalled();
});

import type { Page, Route } from "playwright";
import { expect } from "vitest";

const updatedAt = "2026-11-10T00:00:00Z";
const person = { group: "人物", kind: "profiles", title: "示例", slug: "~profiles/人物/示例~001122334455",
  href: "omem://spaces/other/profiles/人物/示例~001122334455", summary: "负责结算", keywords: ["账期"], updatedAt };

export function recordReply(path: string, route: Route) {
  if (path === "/api/wiki/shop/records") return route.fulfill({ json: [] });
  if (path === "/api/wiki/other/records") return route.fulfill({ json: [person] });
  if (path === "/api/wiki/other/records/profiles/~001122334455")
    return route.fulfill({ json: { ...person, body: "## 角色和职责\n\n核实结算差异", editable: false } });
}

export async function openProfile(page: Page) {
  await page.getByRole("link", { name: "人物与群聊画像", exact: true }).click();
  const listing = page.locator(".wiki-records");
  await listing.getByLabel("筛选人物与群聊画像").fill("账期");
  await listing.getByRole("link", { name: "示例", exact: true }).click();
  const doc = page.locator("article.record-page");
  await doc.getByText("核实结算差异").waitFor();
  expect(await page.locator(".drawer").count()).toBe(0);
  expect(await doc.getByRole("button", { name: "编辑" }).count()).toBe(0);
  await doc.getByRole("button", { name: "复制引用" }).click();
  expect(await page.locator("body").getAttribute("data-copied")).toBe(person.href);
}

export async function checkWikiRecords(page: Page, origin: string) {
  const definition = { group: "数据表", kind: "definitions", title: "到账日", slug: "~definitions/数据表/到账日~001122334466",
    sourceId: "sample", table: "orders.payments", summary: "结算后核对到账日期", keywords: ["隔了几天"], updatedAt };
  const line = { group: "", kind: "lines", title: "结算改造", slug: "~lines/结算改造~123443211234", summary: "", keywords: [], updatedAt };
  let body = "# 到账日\n\n## 适用场景\n\n适用于已结算的订单\n\n## 字段\n\n取实际入账时间，排除撤销。";
  const href = "omem://spaces/shop/definitions/结算/到账日.md";
  const requested: string[] = [];
  await page.route(origin + "/api/**", r => {
    const path = new URL(r.request().url()).pathname;
    requested.push(path);
    const reply = (json: unknown) => r.fulfill({ json });
    if (path === "/api/me") return reply({ id: "demo", role: "owner", perms: [], spaces: null, wiki: ["shop"], manages: null });
    if (path === "/api/modules") return reply([{ id: "wiki" }]);
    if (path === "/api/modules/context") return reply({ activeContextIds: ["pages", "sources", "people", "definitions", "lines", "items"] });
    if (path === "/api/spaces") return reply(["shop", "other"].map(id => ({ id, name: id, kind: "project" })));
    if (path === "/api/wiki/shop/records") return reply([definition, line]);
    if (path.endsWith("/records/definitions/~001122334466")) {
      if (r.request().method() === "PUT") {
        const value = r.request().postDataJSON();
        expect(value).toMatchObject({ base: "w1", revision: "p1" });
        body = value.body;
        return reply({ id: "sample" });
      }
      return reply({ ...definition, id: "sample", href, body, editable: true, base: "w1", revision: "p1" });
    }
    if (path.endsWith("/records/lines/~123443211234"))
      return reply({ ...line, id: "line", body: "## 进度\n\n已经完成去重", href: "omem://spaces/shop/lines/结算改造~123443211234", editable: false });
    if (path === "/api/wiki/other/records") return reply([person]);
    if (path.endsWith("/questions")) return reply({ counts: {}, lapsed: 0, questions: [] });
    if (path.endsWith("/sections")) return reply({ revision: "test", sections: [] });
    if (/^\/api\/wiki\/(shop|other)$/.test(path)) return reply({ pages: [], nav: [], stalePages: [], aliases: [] });
    return r.fallback();
  });
  await page.goto(origin + "/#/wiki/shop/~definitions");
  const list = page.locator(".wiki-records"), doc = page.locator(".record-page");
  await list.getByLabel("筛选数据口径").fill("隔了几天");
  await list.getByText(definition.summary).waitFor();
  await list.getByRole("link", { name: definition.title }).click();
  await doc.getByText("取实际入账时间，排除撤销。").waitFor();
  expect(await doc.locator("h1").count()).toBe(1);
  expect(await doc.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await doc.getByRole("button", { name: "编辑" }).click();
  await doc.getByLabel("页面正文").fill(body + "\n\n以自然日计");
  await doc.getByRole("button", { name: "保存" }).click();
  await doc.getByText("以自然日计").waitFor();
  await page.goto(origin + "/#/wiki/shop/~lines");
  await list.getByRole("link", { name: line.title }).click();
  await doc.getByText("已经完成去重").waitFor();
  expect(await doc.getByRole("link", { name: "查看事项" }).count()).toBe(1);
  await page.goto(origin + "/#/wiki/shop/~definitions?source=sample");
  await doc.getByText("以自然日计").waitFor();
  await page.goto(origin + "/#/wiki/other/~profiles");
  await list.getByText("负责结算").waitFor();
  expect(await page.getByText("到账日", { exact: true }).count()).toBe(0);
  expect(requested.some(p => p.includes("/page/~") || p.includes("/directory/") || p.startsWith("/api/sources/"))).toBe(false);
}

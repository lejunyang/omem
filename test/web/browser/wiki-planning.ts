import type { Page } from "playwright";
import { expect } from "vitest";

export async function checkWikiPlanning(page: Page, base: string) {
  const preview = { id: "p1", status: "done", createdAt: "2026-12-30T14:30:00Z", focus: "梳理售后", revision: "v1", canWrite: true,
    pages: ["申请退款", "退款进度", "按原路退款"].map((title, i) => ({ slug: "after/" + i, title, kind: "guide", question: "什么情况可以退？",
      outline: "先确认支付方式", sectionName: "售后", existing: i === 0, scheduled: i === 1, reason: i === 2 ? "原页已变化" : undefined })),
    domains: [{ name: "售后", aliases: ["退货"], scope: "退款流程", owner: "b", branches: ["abcdef123456"], branchTitles: ["客服手册"], next: "核对到账时间", status: "deferred" }],
    reuse: [{ topic: "订单说明", page: "b:orders/intro", reason: "共用同一套流程" }],
    skipped: [{ topic: "退货时效", to: "new-section", reason: "尚未设置栏目" }],
  };
  const posts: unknown[] = [], writes: unknown[] = [];
  const count = { total: 18, opened: 8, unread: 10, changed: 2, cited: 6 };
  let queued = false, stale = true;
  await page.route(base + "api/wiki/a**", async route => {
    const { pathname: path, searchParams: q } = new URL(route.request().url());
    const json = (json: unknown) => route.fulfill({ json });
    if (path === "/api/wiki/a") return json({ pages: [{ slug: "after/0", title: "申请退款" }], nav: [], stalePages: [], aliases: [] });
    if (path.endsWith("/planning")) {
      const run = q.get("run");
      const plan = run && run !== preview.id ? { ...preview, id: run, status: queued ? "running" : "done", pages: [], domains: [] } : posts.length ? null : preview;
      return json({ plan, spaces: [{ id: "b", name: "项目 B", relation: "related", description: "结算" }] });
    }
    if (path.endsWith("/planning/branches")) {
      const child = q.get("under") === "abcdef123456";
      if (child && stale) {
        stale = false;
        return route.fulfill({ status: 409, json: { error: "目录变化" } });
      }
      return json({ sourceSpace: "a", ...count, branches: [{ title: child ? "客服明细" : "客服手册", hasChildren: !child,
        under: child ? "123456abcdef" : "abcdef123456", samples: ["材料".repeat(80)], ...count }] });
    }
    if (path.endsWith("/planning/write")) {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) {
        preview.revision = "v2";
        return route.fulfill({ status: 409, json: { error: "请核对更新后的计划" } });
      }
      preview.pages[0].scheduled = true;
      return json({ writes: 1, generation: "g" });
    }
    if (path.endsWith("/plan")) {
      posts.push(route.request().postDataJSON());
      queued = true;
      return json({ id: posts.length === 1 ? "p2" : "p3" });
    }
    return route.fallback();
  });
  await page.reload();
  await page.getByRole("button", { name: "规划/更新目录" }).click();
  const sheet = page.getByRole("dialog", { name: "规划 Wiki 目录" });
  const checkbox = sheet.getByRole("checkbox", { name: "申请退款" });
  await checkbox.waitFor();
  expect(await sheet.getByRole("checkbox", { name: "退款进度" }).getAttribute("aria-disabled")).toBe("true");
  expect(await sheet.getByRole("checkbox", { name: "按原路退款" }).getAttribute("aria-disabled")).toBe("true");
  await checkbox.click();
  const submit = sheet.getByRole("button", { name: "写选中的页面" });
  await submit.click();
  await sheet.getByText("请核对更新后的计划").waitFor();
  expect(await checkbox.getAttribute("aria-checked")).toBe("false");
  await checkbox.click();
  await submit.click();
  await sheet.getByText(/已安排写作 1 页/).waitFor();
  expect(writes).toEqual(["v1", "v2"].map(revision => ({ runId: "p1", revision, slugs: ["after/0"] })));
  await sheet.getByRole("button", { name: /选择材料分支/ }).click();
  await sheet.getByRole("button", { name: "展开 客服手册" }).click();
  await sheet.getByRole("button", { name: "从头查看" }).click();
  await sheet.getByRole("button", { name: "展开 客服手册" }).click();
  await sheet.getByRole("checkbox", { name: "选择分支 客服明细" }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await sheet.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await sheet.getByRole("radio", { name: /复用与遗漏/ }).click();
  await sheet.getByText("缺少合适栏目").waitFor();
  await sheet.getByRole("radio", { name: /业务/ }).click();
  await sheet.getByText(/建议主文放在「项目 B」/).waitFor();
  await sheet.getByRole("button", { name: "继续调查", exact: true }).click();
  expect(posts).toEqual([]);
  expect(await sheet.getByLabel("规划重点").inputValue()).toContain("核对到账时间");
  await sheet.locator("form").getByRole("button", { name: "调查所选分支" }).click();
  await sheet.getByText("正在调查").waitFor();
  expect(posts).toEqual([{ focus: expect.stringContaining("售后"), autoWrite: false, branches: ["abcdef123456"] }]);
  expect(page.url()).toContain("planning=p2");
  queued = false;
  await sheet.getByRole("button", { name: "刷新" }).click();
  await sheet.getByText("规划完成").waitFor();
  await sheet.getByRole("button", { name: "最近规划" }).click();
  await sheet.getByRole("button", { name: "只做规划" }).click();
  await sheet.getByText("正在调查").waitFor();
  expect(posts[1]).toEqual({ autoWrite: false });
  expect(writes).toHaveLength(2);
}

import { describe, expect, it } from "vitest";
import { isWatchLocateMessage, isWatchMessage, normalizeWatchLocate } from "./watch-messages.ts";
import { normalizePageContext } from "../here/page-context.ts";

// 「在页面上标出来」用的定位来自 omem：按不可信数据校验、限长，只认固定形状
describe("观察：按 omem 给的定位标出来", () => {
  const ok = { type: "omem-watch:locate", tabId: 7, url: "https://shop.example.test/orders?token=abc&page=2#top", locator: { css: "#orders", role: "table", name: "订单", heading: "订单列表" } };

  it("形状对的收下：地址遮掉密钥、定位四个字段", () => {
    const message = normalizeWatchLocate(ok);
    expect(message?.tabId).toBe(7);
    expect(message?.locator).toEqual(ok.locator);
    expect(message?.url).not.toContain("abc");
    expect(isWatchLocateMessage(ok)).toBe(true);
    // 不走本地任务那一路（watch-service 不处理它）
    expect(isWatchMessage(ok)).toBe(false);
  });

  it("超长、缺字段、不是 http(s)、标签页不对的都不收；多余字段丢掉", () => {
    expect(normalizeWatchLocate({ ...ok, locator: { css: "x".repeat(2001) } })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, locator: { role: "table" } })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, locator: "#orders" })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, url: "javascript:alert(1)" })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, url: "https://shop.example.test/" + "a".repeat(5000) })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, tabId: -1 })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, tabId: 1.5 })).toBeNull();
    expect(normalizeWatchLocate({ ...ok, type: "omem-watch:highlight" })).toBeNull();
    const extra = normalizeWatchLocate({ ...ok, script: "alert(1)", locator: { ...ok.locator, name: "n".repeat(400), onclick: "x" } });
    expect(extra && Object.keys(extra).sort()).toEqual(["locator", "tabId", "type", "url"]);
    expect(extra?.locator.name?.length).toBeLessThanOrEqual(300);
    expect(extra && "onclick" in extra.locator).toBe(false);
  });

  it("「这一页」的观察项带定位：形状不对的定位丢掉，条目照留", () => {
    const result = normalizePageContext({ groups: [{ id: "watches", total: 2, items: [
      { type: "watch", id: "w-1", title: "订单", url: "https://shop.example.test/orders", locator: { css: "#orders", heading: "订单列表" } },
      { type: "watch", id: "w-2", title: "库存", url: "https://shop.example.test/orders", locator: { css: 5 } }
    ] }] });
    const items = result.groups[0]?.items ?? [];
    expect(items[0]).toMatchObject({ id: "w-1", locator: { css: "#orders", heading: "订单列表" } });
    expect(items[1]).toMatchObject({ id: "w-2" });
    expect(items[1] && "locator" in items[1]).toBe(false);
  });
});

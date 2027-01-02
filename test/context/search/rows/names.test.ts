import { describe, expect, it } from "vitest";
import { namePlaces, nameProbes, type NamedRow } from "../../../../src/context/search/rows/names.ts";

describe("按原名找", () => {
  it("标识符整个对上，中文名在句子里也认得出，大小写、全角和点号两边的空格不计", () => {
    const some = (q: string) => new Set(nameProbes(q));
    const orders = some("怎么读 SHOP . orders 的数据");
    expect(orders).toContain("shop.orders");
    for (const part of ["orders", "shop", "op.orders"]) expect(orders).not.toContain(part);
    const column = some("ads.orders.order_id 为空是什么意思");
    for (const name of ["ads.orders.order_id", "ads.orders"]) expect(column).toContain(name);
    for (const name of ["order_id", "orders.order_id"]) expect(column).not.toContain(name);
    expect(some("《交易明细》在哪")).toContain("交易明细");
    expect(some("ｏｒｄｅｒ_ｉｄ 是什么")).toContain("order_id");
    expect(some("查 orders_archive")).not.toContain("orders");
    expect([...some("单")]).toEqual([]);
    // `name` 行里还记着口径引用了哪几份材料，拿编号来问时不当成名字。
    expect(some("src:s0abc")).not.toContain("src:s0abc");
  });

  it("问题再长，要试的名字也就几千个，长问题末尾的标识符照样认得", () => {
    for (const n of [40, 400, 4000]) {
      // 字都不一样，试的名字最多。
      const said = Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + i * 5)).join("");
      const probes = nameProbes(`${said}，看 shop.refunds`);
      expect(probes.length).toBeLessThan(4000);
      expect(probes).toContain("shop.refunds");
    }
  });

  it("正式叫这个名字的排在前面，长的名字先算，几条都叫这个名字时越多越靠后", () => {
    const row = (item: string, text: string, heading?: string): NamedRow => ({ kind: "definitions", item, part: "name", at: "", text, place: heading ? { heading } : {} });
    const places = (rows: NamedRow[]) => Object.fromEntries(namePlaces(rows).map(r => [r.item, r.rank]));
    // 有谁正式叫这个名字，拿它当别名的那份就不算。
    expect(places([row("甲", "shop.orders"), row("乙", "shop.orders", "别名")])).toEqual({ 甲: 0 });
    expect(places([row("甲", "order_id", "字段名"), row("乙", "shop.orders")])).toEqual({ 乙: 0, 甲: 1 });
    expect(places([row("甲", "order_id", "字段名"), row("乙", "order_id", "字段名")])).toEqual({ 甲: 3, 乙: 3 });
    // 一条内容对上好几个名字时只排一次。
    expect(places([row("甲", "退单量", "别名"), row("甲", "退款单数")])).toEqual({ 甲: 0 });
    const shared = Object.values(places(Array.from({ length: 8 }, (_, i) => row(`第${i}份`, "pay_time", "字段名"))));
    expect(shared.every(rank => rank >= 60)).toBe(true);
  });
});

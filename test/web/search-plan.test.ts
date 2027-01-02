import { describe, expect, it } from "vitest";
import { changedCount, changeOf, draftOf, inForce, inherited, levels, type PlanPatch, type PlanView, withField } from "../../web/src/modules/search/lib/plan.ts";

const view = (patch: PlanPatch = {}, above: PlanPatch = {}) => ({
  patch, above,
  kinds: [
    { name: "sources", label: "材料", in: [] }, { name: "chat", label: "聊天", in: ["sources"] },
    { name: "work", label: "工作文件", in: ["sources"] }, { name: "definitions", label: "口径", in: ["work"] }, { name: "pages", label: "知识页", in: [] },
    { name: "people", label: "人物", in: ["pages"] }, { name: "cases", label: "案例", in: ["work", "pages"] }, { name: "memory", label: "记忆", in: [], usual: { max: 3 } },
  ],
  routes: [{ name: "fts", label: "材料按词", usual: 0.5 }, { name: "vector", label: "按意思", usual: 1 }],
} satisfies Partial<PlanView>);

describe("检索方式在页面上怎么读", () => {
  it("没写的先看上一层，再看默认和大类", () => {
    const v = view({ kinds: { sources: { days: 90 } } }, { kinds: { chat: { weight: 2 }, pages: false, memory: { days: 30 } } }), draft = draftOf(v);
    expect(inherited(v, draft, "chat", "weight")).toEqual({ value: 2, from: "全局" });
    expect(inherited(v, draft, "chat", "days")).toEqual({ value: 90, from: "材料" });
    expect(inherited(v, draft, "people", "weight")).toEqual({ value: 0, from: "全局" });
    expect(inherited(v, draft, "memory", "max")).toEqual({ value: 3, from: "默认" });
    expect(inherited(v, draft, "cases", "days")).toEqual({ from: "默认" });
    expect(inherited(view(), draftOf(view()), "chat", "weight")).toEqual({ value: 1, from: "默认" });
    // 隔着一层的也跟。
    expect(inherited(v, draft, "definitions", "days")).toEqual({ value: 90, from: "材料" });
    expect(inherited(v, withField(v, draft, "work", "weight", 0), "definitions", "weight")).toEqual({ value: 0, from: "工作文件" });
  });

  it("上一层说不查的，这一层写了别的就照常查", () => {
    const v = view({}, { kinds: { chat: false } }), draft = withField(v, draftOf(v), "chat", "days", 30);
    expect(inherited(v, draft, "chat", "weight")).toEqual({ value: 1, from: "默认" });
  });

  it("大类最多几条不算到小类头上", () => {
    const v = view({ kinds: { sources: { max: 5 } } });
    expect(inherited(v, draftOf(v), "chat", "max")).toEqual({ from: "默认" });
  });
});

describe("下拉打开时停在哪一档", () => {
  it("停在实际在用的那一档，没写过的也是，不会停在“不查”上", () => {
    const v = view({ kinds: { sources: { days: 90 } } }, { kinds: { chat: { weight: 1.3 }, pages: false } }), draft = draftOf(v);
    const at = (name: string, field: "weight" | "max" | "days") => { const now = inForce(v, draft, name, field); return levels(field, now).find((o) => o.value === now)?.label; };
    expect(at("memory", "weight")).toBe("1 份");
    expect(at("chat", "weight")).toBe("1.3 份");
    expect(at("people", "weight")).toBe("不查");
    expect([at("chat", "days"), at("memory", "days"), at("memory", "max")]).toEqual(["90 天", "不限", "3 条"]);
  });
});

describe("改了哪几处", () => {
  it("没动是空的，动过的只写不一样的，去掉的写 null", () => {
    const v = view({ kinds: { chat: { weight: 2, days: 30 }, pages: false }, routes: { fts: 1 }, rerank: 40, here: 1.5 }), draft = draftOf(v);
    expect(changeOf(v, draft)).toBeNull();
    const { days: _, ...chat } = draft.kinds.chat;
    const next = { ...draft, kinds: { chat: { ...chat, weight: 3 }, memory: { weight: 0 } }, routes: { vector: 2 }, rerank: 0, here: undefined };
    const change = changeOf(v, next);
    expect(change).toEqual({ kinds: { chat: { weight: 3, days: null }, pages: null, memory: false }, routes: { fts: null, vector: 2 }, rerank: false, here: null });
    expect(changedCount(change)).toBe(7);
  });

  it("选回和没写时一样的，就当没写", () => {
    const v = view({}, { kinds: { chat: { weight: 2, days: 30 } } }), draft = draftOf(v);
    const one = withField(v, draft, "chat", "weight", 1);
    expect(one.kinds).toEqual({ chat: { weight: 1 } });
    expect(withField(v, one, "chat", "weight", 2).kinds).toEqual({});
    // 上一层限着天数，要放开就得写一个大得等于没有的。
    expect(withField(v, draft, "chat", "days", 3650).kinds).toEqual({ chat: { days: 3650 } });
    expect(withField(v, draft, "people", "days", 3650).kinds).toEqual({});
  });

  it("档位里没有的值也列得出来", () => {
    expect(levels("days", 45).map((o) => o.label)).toEqual(["不限", "7 天", "14 天", "30 天", "45 天", "90 天", "半年", "一年"]);
    expect(levels("weight").map((o) => o.label)).toEqual(["不查", "0.5 份", "0.8 份", "0.9 份", "1 份", "1.1 份", "1.2 份", "1.5 份", "2 份", "3 份"]);
  });
});

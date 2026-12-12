import { describe, expect, it } from "vitest";
import { locateProbeElement } from "../../inject/overlay/walk-locate";
import {
  elementLabel,
  expectLine,
  findingCopyText,
  findingProtoComment,
  groupFindings,
  lastSegment,
  markLabel,
  pageChange,
  pageLabel,
  ruleName,
  type WalkFinding,
  walkSummary
} from "./walk";

const finding = (id: string, over: Partial<WalkFinding> = {}): WalkFinding => ({
  id, check: "uck1", kind: "page", rule: "token-color", layer: "rule", level: "error", status: "open",
  sel: "body > div.refund-card > h3", tag: "h3", text: "申请退款", expected: "颜色用 token", actual: "文字颜色：#1678fe", fix: "换成 token primary", ...over
});

describe("走查：问题分组和摘要", () => {
  const list = [
    finding("a"),
    finding("b", { rule: "contrast", level: "warn", actual: "对比度 3.1" }),
    finding("c", { rule: "spacing-scale", sel: "body > div.refund-card", text: undefined }),
    finding("d", { rule: "contrast", level: "warn" }),
    finding("e", { status: "ignored", note: "品牌色" }),
    finding("f", { rule: "compare.style.fontSize", kind: "compare", level: "error" }),
    finding("g", { rule: "pattern-consistency", level: "design" })
  ];

  it("按规则分组：错误的组在前，同级按条数；组内保持页面上的顺序，已忽略的另列", () => {
    const groups = groupFindings(list);
    expect(groups.map((g) => [g.rule, g.items.map((i) => i.id)])).toEqual([
      ["compare.style.fontSize", ["f"]],
      ["spacing-scale", ["c"]],
      ["token-color", ["a"]],
      ["contrast", ["b", "d"]],
      ["pattern-consistency", ["g"]]
    ]);
    expect(groups[3]).toMatchObject({ name: "文字对比度不够", level: "warn" });
    expect(groupFindings(list, "ignored").map((g) => g.items.map((i) => i.id))).toEqual([["e"]]);
    expect(groupFindings([])).toEqual([]);
  });

  it("摘要按现在的状态数，没有问题时说清楚", () => {
    const s = walkSummary({ findings: list, nodes: 412, spec: "example-shop", space: { id: "shop", name: "示例商城" } });
    expect(s).toMatchObject({ error: 3, warn: 2, design: 1, ignored: 1, clean: false, spec: "规范 example-shop · 示例商城" });
    expect(s.line).toBe("3 个错误 · 2 个提醒 · 1 处规范要改 · 查了 412 个元素");
    const clean = walkSummary({ findings: [finding("x", { status: "ignored" })], nodes: 9, spec: "s", space: { id: "a", name: "A" } });
    expect(clean).toMatchObject({ clean: true, line: "没有要处理的问题 · 查了 9 个元素" });
  });

  it("规则名：页面规则查表，对照检查按层和属性拼，认不出的原样给", () => {
    expect(ruleName("text-overflow")).toBe("文字被裁掉了");
    expect(ruleName("compare.relation.gap")).toBe("对照 · 布局 · 间隔");
    expect(ruleName("compare.component.missing")).toBe("对照 · 组件 · 基准里有、页面里没有");
    expect(ruleName("compare.new.thing")).toBe("对照 · new · thing");
    expect(ruleName("future-rule")).toBe("future-rule");
  });
});

describe("走查：元素怎么称呼、复制和提给原型", () => {
  it("选择器取最后一段（跨 Shadow DOM 取最里面那段），带上组件名和文字开头", () => {
    expect(lastSegment("body > div.a > span:nth-of-type(2)")).toBe("span:nth-of-type(2)");
    expect(lastSegment("#app > x-card >>> div.inner > button.ok")).toBe("button.ok");
    expect(lastSegment(undefined)).toBe("");
    expect(elementLabel({ sel: "body > button.acme-btn", comp: "Button", text: "  提交\n申请 " })).toEqual({ name: "Button · button.acme-btn", text: "提交 申请" });
    expect(elementLabel({ sel: undefined }).name).toBe("（整页）");
    expect(elementLabel({ sel: "p", text: "这是一段很长很长的说明文字，超过二十四个字的部分会被省略掉" }).text).toMatch(/…$/);
  });

  it("期望 → 实际；复制成几行文字；页面标记上的一句话", () => {
    expect(expectLine({ expected: "8px", actual: "7px" })).toBe("8px → 7px");
    expect(expectLine({ actual: "7px" })).toBe("7px");
    expect(expectLine({})).toBe("");
    expect(findingCopyText(finding("a", { src: "src/Refund.vue:27" }))).toBe(
      "错误 · 颜色不是 token\n元素：body > div.refund-card > h3（申请退款）\n期望：颜色用 token\n实际：文字颜色：#1678fe\n建议：换成 token primary\n源码：src/Refund.vue:27"
    );
    expect(markLabel(finding("a"))).toBe("错误 · 颜色不是 token：文字颜色：#1678fe");
  });

  it("提给原型：正文一句话，定位用选择器、文字和量到的位置，规则和建议进附注", () => {
    const page = "http://127.0.0.1:4320/pv/pvab12/refund/1?__mock=preset:pending";
    const draft = findingProtoComment(finding("a"), page, { rect: { x: 10, y: 300, w: 120, h: 22 }, viewport: { w: 1280, h: 800 } });
    expect(draft).toEqual({
      body: "[走查] 颜色不是 token：h3「申请退款」 颜色用 token → 文字颜色：#1678fe",
      pageUrl: page,
      selector: "body > div.refund-card > h3",
      anchor: { text: "申请退款", rect: { x: 10, y: 300, w: 120, h: 22 }, viewport: { w: 1280, h: 800 } },
      note: "- 规则：token-color（错误）\n- 期望：颜色用 token\n- 实际：文字颜色：#1678fe\n- 建议：换成 token primary"
    });
    expect(findingProtoComment(finding("b", { sel: undefined, text: undefined }), page)).not.toHaveProperty("selector");
  });

  it("地址只显示主机和路径", () => {
    expect(pageLabel("https://shop.example.test/refund/1?tab=2#x")).toBe("shop.example.test/refund/1");
    expect(pageLabel("https://shop.example.test/")).toBe("shop.example.test");
    expect(pageLabel("不是地址")).toBe("不是地址");
  });
});

describe("走查：页面变了没有", () => {
  it("地址变了（含 hash）算变了；同一地址又加载过一次算刷新过", () => {
    const walked = { url: "https://shop.example.test/refund/1", loadedAt: 2 };
    expect(pageChange(walked, { url: walked.url, loadedAt: 2 })).toBeNull();
    expect(pageChange(walked, { url: walked.url, loadedAt: 3 })).toBe("reloaded");
    expect(pageChange(walked, { url: `${walked.url}#tab`, loadedAt: 2 })).toBe("moved");
    expect(pageChange(walked, { url: "https://shop.example.test/refund/2", loadedAt: 5 })).toBe("moved");
  });
});

describe("走查：按快照的选择器在页面上找回元素", () => {
  /** 假的文档：querySelector 按表回答；元素可以带 shadowRoot 或 contentDocument */
  const scope = (map: Record<string, unknown>) => ({ querySelector: (css: string) => (css === "[" ? (() => { throw new SyntaxError(); })() : (map[css] as Element) ?? null) });

  it("同一文档里直接找；跨 Shadow DOM、同源 iframe 逐段往里找", () => {
    const button = { tagName: "BUTTON" };
    const inner = scope({ "div.inner > button.ok": button });
    const host = { tagName: "X-CARD", shadowRoot: inner };
    const frameDoc = scope({ "#pay": button });
    const frame = { tagName: "IFRAME", contentDocument: frameDoc };
    const doc = scope({ "body > h3": { tagName: "H3" }, "#app > x-card": host, "body > iframe": frame });
    expect(locateProbeElement(doc, "body > h3")).toEqual({ tagName: "H3" });
    expect(locateProbeElement(doc, "#app > x-card >>> div.inner > button.ok")).toBe(button);
    expect(locateProbeElement(doc, "body > iframe >>> #pay")).toBe(button);
  });

  it("找不到、关着的 Shadow root、跨域 iframe、写法不认：都返回 null", () => {
    const closed = { tagName: "X-CARD", shadowRoot: null };
    const foreign = { tagName: "IFRAME", get contentDocument(): Document { throw new Error("跨域"); } };
    const doc = scope({ "x-card": closed, iframe: foreign });
    expect(locateProbeElement(doc, "div.gone")).toBeNull();
    expect(locateProbeElement(doc, "x-card >>> button")).toBeNull();
    expect(locateProbeElement(doc, "iframe >>> button")).toBeNull();
    expect(locateProbeElement(doc, "[")).toBeNull();
    expect(locateProbeElement(doc, "")).toBeNull();
  });
});

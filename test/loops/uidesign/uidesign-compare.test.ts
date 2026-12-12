import { describe, expect, it } from "vitest";
import { compareProbes, compareText, type CompareOptions } from "../../../src/loops/uidesign/check/compare.ts";
import { DEFAULT_TOLERANCE, type Probe, type ProbeNode, type Spec } from "../../../src/loops/uidesign/types.ts";

const spec = (): Spec => ({
  name: "示例商城", tokens: { version: 1, color: {}, space: [], radius: [], font: { size: [], weight: [] } },
  components: [], patterns: [], rules: [], exceptions: [], tolerance: { ...DEFAULT_TOLERANCE }, readme: "",
});
const node = (id: string, fields: Partial<ProbeNode> = {}): ProbeNode => ({
  id, sel: `.${id}`, tag: "div", box: [0, 0, 100, 24], style: {}, children: [], ...fields,
});
const probe = (root: ProbeNode, source: Probe["source"] = "browser"): Probe => ({
  root, source, url: "https://shop.example/refund", viewport: [1024, 768], dpr: 1, at: "2026-01-01T00:00:00Z",
});
const run = (e: ProbeNode, a: ProbeNode, opts?: CompareOptions, s = spec()) => compareProbes(probe(e), probe(a), s, opts);
const button = { name: "Button" };
const rules = (result: ReturnType<typeof compareProbes>) => result.findings.map((f) => f.rule);

describe("comparison pairing", () => {
  it("uses component identity across positions, exact text across tags, and position to disambiguate repeats", () => {
    const e = node("e", { children: [
      node("e-card", { comp: { name: "退款卡片", custom: true } }),
      node("e-label", { text: "退款记录", box: [0, 150, 100, 24], tag: "text" }),
      node("e-left", { comp: button, box: [0, 300, 100, 24] }),
      node("e-right", { comp: button, box: [100, 300, 100, 24] }),
    ] });
    const a = node("a", { children: [
      node("a-right", { comp: button, box: [100, 300, 100, 24] }),
      node("a-left", { comp: button, box: [0, 300, 100, 24] }),
      node("a-label", { text: "退款记录", box: [0, 214, 100, 24], tag: "span" }),
      node("a-card", { comp: { name: "退款卡片" }, box: [0, 900, 100, 24] }),
    ] });
    const result = run(e, a);
    expect(result.pairs.slice(0, 4)).toEqual([
      { expected: "e", actual: "a", given: false, score: 1 },
      { expected: "e-left", actual: "a-left", given: false, score: 0.7 },
      { expected: "e-right", actual: "a-right", given: false, score: 0.7 },
      { expected: "e-card", actual: "a-card", given: false, score: 0.5 },
    ]);
    expect(result.pairs[4]).toMatchObject({ expected: "e-label", actual: "a-label", given: false });
    expect(result.pairs[4].score).toBeCloseTo(0.34);
    expect(result.findings).toEqual([]);
  });

  it("folds both wrapper chains, rebases their offsets, and reports only the remaining unmatched nodes", () => {
    const e = node("e", { children: [
      node("e-wrap", { box: [0, 55, 100, 24], children: [node("e-label", { text: "退款申请详情A" })] }),
      node("e-lost", { sel: "1:2", name: "审核说明", tag: "frame", box: [0, 300, 100, 24] }),
    ] });
    const a = node("a", { children: [
      node("a-wrap", { box: [0, 45, 100, 24], style: { bg: "transparent", border: "0px solid black", shadow: "none", gap: 0, pad: [0, 0, 0, 0] }, children: [
        node("a-label", { text: "退款申请详情B", box: [0, 10, 100, 24] }),
      ] }),
      node("a-extra-wrap", { children: [node("a-extra", { text: "退款", src: "src/Refund.vue:23" })] }),
    ] });
    const result = compareProbes(probe(e, "figma"), probe(a), spec());
    expect(result.nodes).toEqual({ expected: 4, actual: 5 });
    expect(result.pairs[1]).toEqual({ expected: "e-label", actual: "a-label", given: false, score: 0.38 });
    expect(result.unmatched).toEqual({ expected: ["e-lost"], actual: ["a-extra"] });
    expect(result.findings).toEqual([
      expect.objectContaining({ id: "cmp:compare.component.missing:e-lost:", layer: "component", level: "error", expected: "审核说明" }),
      expect.objectContaining({ rule: "compare.style.text", level: "warn", delta: 1 }),
      expect.objectContaining({ id: "cmp:compare.component.extra::a-extra", level: "design", node: ".a-extra", file: "src/Refund.vue", line: 23, actual: "退款" }),
    ]);
  });

  const card = (id: string, x: number, tag = "div", label = "查看退款记录") => node(id, {
    tag, box: [x, 0, 100, 60],
    children: [node(`${id}-label`, { text: label }), node(`${id}-button`, { comp: button, box: [0, 30, 80, 24] })],
  });
  const row = (id: string, children: ProbeNode[]) => node(id, { children });

  it("pairs same-size anonymous containers and continues pairing their descendants", () => {
    const result = run(row("e", [card("e-card", 0)]), row("a", [card("a-card", 0)]));
    expect(result.pairs.map(({ expected, actual }) => [expected, actual])).toEqual([
      ["e", "a"], ["e-card", "a-card"], ["e-card-button", "a-card-button"], ["e-card-label", "a-card-label"],
    ]);
    expect(result.pairs[1].score).toBeGreaterThan(0.4);
    expect(result.unmatched).toEqual({ expected: [], actual: [] });
  });

  it("uses both the length tolerance and relative size to pair anonymous nodes", () => {
    const result = run(row("e", [node("e-box", { box: [0, 0, 20, 100] })]),
      row("a", [node("a-box", { box: [0, 0, 23, 110] })]), undefined,
      { ...spec(), tolerance: { ...DEFAULT_TOLERANCE, length: 3 } });
    expect(result.pairs[1]).toMatchObject({ expected: "e-box", actual: "a-box" });
  });

  it.each([10, 210])("pairs %i repeated anonymous cards by position, regardless of sibling order", (count) => {
    const cards = (prefix: string, offset: number) => Array.from({ length: count }, (_, i) => card(`${prefix}-${i}`, i * 55 + offset));
    const result = run(row("e", cards("e", 0)), row("a", cards("a", 4).reverse()));
    expect(result.pairs).toHaveLength(count * 3 + 1);
    expect(result.pairs.every(({ expected, actual }) => expected.slice(1) === actual.slice(1))).toBe(true);
  });

  it("prefers stronger descendant overlap when cards have shifted and one has an extra child", () => {
    const first = card("a-first", 15, "div", "退款进度");
    first.children.push(node("a-first-note", { text: "正在审核" }));
    const result = run(row("e", [card("e-first", 0, "div", "退款进度"), card("e-second", 15)]),
      row("a", [card("a-second", 0), first]));
    expect(result.pairs.filter(({ expected }) => /^e-(first|second)$/.test(expected))).toEqual([
      expect.objectContaining({ expected: "e-second", actual: "a-second" }),
      expect.objectContaining({ expected: "e-first", actual: "a-first" }),
    ]);
  });

  it("pairs Figma containers with different tags using size and descendant structure", () => {
    const e = probe(row("e", [card("e-card", 0, "frame")]), "figma");
    const a = probe(row("a", [card("a-card", 12, "section")]));
    const result = compareProbes(e, a, spec());
    expect(result.pairs[1]).toMatchObject({ expected: "e-card", actual: "a-card" });
    expect(result.unmatched).toEqual({ expected: [], actual: [] });
  });

  it("rejects nearby bare tags of very different sizes and text-to-non-text pairs", () => {
    const result = run(node("e", { children: [node("e-div"), node("e-button", { comp: button, text: "退款" })] }),
      node("a", { children: [node("a-div", { box: [1, 1, 350, 240] }), node("a-button", { comp: button })] }));
    expect(result.unmatched).toEqual({ expected: ["e-div", "e-button"], actual: ["a-div", "a-button"] });
    expect(result.pairs).toHaveLength(1);
    const onlyStyle = run(node("e", { children: [node("e-div")] }), node("a"), { layers: ["style"] });
    expect(onlyStyle.unmatched).toEqual({ expected: ["e-div"], actual: [] });
    expect(onlyStyle.findings).toEqual([]);
  });

  it("starts at explicit regions, reserves nested anchors, and validates ids on both sides", () => {
    const branch = (id: string, children: ProbeNode[]) => node(id, { comp: { name: "退款区域" }, children });
    const e = node("e", { children: [branch("e-region", [node("e-first", { comp: button }), node("e-second", { comp: button })]), node("e-outside")] });
    const a = node("a", { children: [branch("a-region", [node("a-first", { comp: button }), node("a-second", { comp: button })]), node("a-outside")] });
    const region = { expected: "e-region", actual: "a-region" };
    const reserved = { expected: "e-first", actual: "a-second" };
    const result = run(e, a, { pairs: [region, reserved] });
    expect(result.pairs).toEqual([
      { ...region, score: 1, given: true }, { ...reserved, score: 1, given: true },
      { expected: "e-second", actual: "a-first", score: 0.7, given: false },
    ]);
    expect(result.unmatched).toEqual({ expected: [], actual: [] });
    expect(() => run(e, a, { pairs: [{ ...region, expected: "missing-e" }] })).toThrow(/基准.*missing-e/);
    expect(() => run(e, a, { pairs: [{ ...region, actual: "missing-a" }] })).toThrow(/页面.*missing-a/);
    expect(() => run(e, a, { pairs: [region, { ...region, actual: "a-first" }] })).toThrow(/不是一对一/);
  });
});

describe("comparison layers", () => {
  it("checks component names and shared variant keys without duplicating finding ids", () => {
    const e = node("e", { comp: { name: "Button", variants: { Type: "Primary", Size: "Large", State: "Active" } } });
    const a = node("a", { comp: { name: "Button", variants: { Type: "Default", Size: "Small", Extra: "On" } } });
    expect(run(e, a).findings).toEqual([expect.objectContaining({ rule: "compare.component.variant", expected: "Type=Primary，Size=Large", actual: "Type=Default，Size=Small" })]);
    expect(rules(run(e, node("none")))).toEqual(["compare.component.name"]);
    expect(rules(run(e, node("other", { comp: { name: "Input" } })))).toEqual(["compare.component.name"]);
    expect(rules(run(e, node("same", { comp: { name: "Button", variants: { Type: "Primary" } } })))).toEqual([]);
  });

  it("compares Figma paints and typography to browser values, inclusive at each tolerance", () => {
    const e = node("1:2", { sel: "1:2", name: "退款标题", tag: "text", text: "申请退款", vars: { color: "text/default" }, style: {
      fontSize: 14, fontWeight: 400, lineHeight: 20, color: "#111", bg: "#fff", radius: 6,
      border: "1px solid #111", shadow: "0px 2px 4px 0px #0008, 0px 4px 8px 0px #123", opacity: 0.8,
    } });
    const a = node("label", { src: "src/Refund.vue:12", text: "申请退款", style: {
      fontSize: 15, fontWeight: 500, lineHeight: 22, color: "rgb(21,17,17)", bg: "white", radius: 8,
      border: "3px solid rgb(17,21,17)", shadow: "rgba(0, 0, 0, .53) 0px 4px 6px, rgb(17, 34, 51) 0 4px 8px", opacity: 0.83,
    } });
    const figma = (actual: ProbeNode) => compareProbes(probe(e, "figma"), probe(actual), spec());
    expect(figma(a).findings).toEqual([]);
    const result = figma({ ...a, style: { ...a.style, fontSize: 16, fontWeight: 501, lineHeight: 23, color: "rgb(22,17,17)",
      bg: "#eee", radius: 9, border: "4px solid #777", shadow: "0px 5px 4px #0008, 0px 4px 8px #123", opacity: 0.84 } });
    expect(rules(result)).toEqual(["fontSize", "fontWeight", "lineHeight", "color", "bg", "radius", "opacity", "border", "shadow"].map((p) => `compare.style.${p}`));
    expect(result.findings[0]).toEqual({ id: "cmp:compare.style.fontSize:1:2:label", rule: "compare.style.fontSize", layer: "style",
      level: "error", file: "src/Refund.vue", line: 12, node: ".label", expected: "14px", actual: "16px", delta: 2, status: "open" });
  });

  it("reports missing baseline styles but ignores new page-only styles and typography on non-text", () => {
    const e = node("e", { style: { fontSize: 20, bg: "white", radius: 3, border: "1px solid #111", shadow: "0 2px 4px #111" } });
    const a = node("a", { style: { opacity: 0.1 } });
    expect(rules(run(e, a))).toEqual(["bg", "radius", "border", "shadow"].map((p) => `compare.style.${p}`));
    expect(run(e, a).findings.every((f) => f.actual === "未采集到")).toBe(true);
  });

  it("distinguishes a nearby typo from changing data and propagates skipped dimensions to ancestors", () => {
    const e = node("e", { box: [0, 0, 200, 100], children: [
      node("e-summary", { comp: { name: "退款汇总" }, children: [node("e-value", { text: "128", comp: { name: "金额" }, style: { color: "black" } })] }),
      node("e-caption", { text: "查看退款记录", box: [0, 70, 100, 24] }),
    ] });
    const a = node("a", { box: [0, 0, 250, 140], children: [
      node("a-summary", { comp: { name: "退款汇总" }, box: [0, 0, 130, 30], children: [node("a-value", { text: "20256", comp: { name: "金额" }, box: [0, 0, 140, 33], style: { color: "red" } })] }),
      node("a-caption", { text: "查看退款记录页", box: [0, 70, 100, 30] }),
    ] });
    const result = run(e, a);
    expect(result.findings.map((f) => [f.rule, f.node, f.level])).toEqual([
      ["compare.size.height", ".a-caption", "error"], ["compare.style.color", ".a-value", "error"], ["compare.style.text", ".a-caption", "warn"],
    ]);
    expect(run(e, a, { layers: ["size"] }).findings.map((f) => f.node)).toEqual([".a-caption"]);
  });

  it("keeps size checks when a shared prefix alone identifies a non-typo label", () => {
    const row = (id: string, text: string, height: number) => node(id, { children: [node(`${id}-label`, { text, box: [0, 0, 100, height] })] });
    const result = run(row("e", "退款申请详情：等待审核", 24), row("a", "退款申请详情：重新提交", 34));
    expect(rules(result)).toEqual(["compare.size.height"]);
  });

  it("infers gap on either axis and normalizes alignment; reports direction, padding and the worst gap difference", () => {
    for (const dir of ["row", "column"] as const) {
      const axis = dir === "row" ? 0 : 1;
      const group = (id: string, origins: number[], style: ProbeNode["style"]) => node(id, {
        style, children: origins.map((v, i) => {
          const box: ProbeNode["box"] = [0, 0, 20, 20];
          box[axis] = v;
          return node(`${id}-${i}`, { comp: { name: `退款块-${i}` }, box });
        }),
      });
      const e = group("e", [0, 28, 56], { dir, gap: 8, pad: [4, 8, 12, 16], align: "MIN", justify: "SPACE_BETWEEN" });
      const a = group("a", [58, 29, 0], { dir, pad: [6, 6, 12, 16], align: "flex-start", justify: "space-between" });
      expect(run(e, a, { layers: ["relation"] }).findings).toEqual([]);
      const bad = group("bad", [0, 40, 68], { dir, pad: [7, 8, 12, 12], align: "MAX", justify: "normal" });
      expect(run(e, bad, { layers: ["relation"] }).findings).toEqual([
        expect.objectContaining({ rule: "compare.relation.gap", actual: "20px", expected: "8px", delta: 12 }),
        expect.objectContaining({ rule: "compare.relation.pad", actual: "上=7px，左=12px", delta: 4 }),
        expect.objectContaining({ rule: "compare.relation.align", actual: "MAX", expected: "MIN" }),
      ]);
      const changed = { ...a, style: { ...a.style, dir: dir === "row" ? "column" as const : "row" as const, gap: 8, justify: "center" } };
      expect(rules(run(e, changed, { layers: ["relation"] }))).toEqual(["compare.relation.dir", "compare.relation.justify"]);
    }
  });

  it("treats width as responsive when both sides fill their respective content boxes", () => {
    const group = (id: string, width: number, pad: number, childWidth: number, height: number) => node(id, {
      box: [0, 0, width, 100], style: { pad: [0, pad, 0, pad] },
      children: [node(`${id}-row`, { comp: button, box: [0, 0, childWidth, height] })],
    });
    const e = group("e", 200, 10, 180, 24);
    const a = group("a", 300, 20, 260, 26);
    expect(run(e, a, { layers: ["size"] }).findings.map((f) => f.node)).toEqual([".a"]);
    const result = run(e, group("a", 300, 20, 250, 27), { layers: ["size"] });
    expect(result.findings.map((f) => [f.node, f.rule, f.delta])).toEqual([
      [".a", "compare.size.width", 100], [".a-row", "compare.size.width", 70], [".a-row", "compare.size.height", 3],
    ]);
  });
});

describe("comparison reporting and scale", () => {
  it("allows matching properties only, including selectors on folded ancestors, without affecting siblings", () => {
    const s = spec();
    s.components = [{ name: "Button", code: { import: "@acme/ui" }, overrides: [{ where: ".toolbar", props: {
      fontSize: "13px", lineHeight: "1.5", height: 30, "background-color": "#abc", "border-color": "red", boxShadow: "0 2px 4px #aaa",
    } }] }];
    const eStyle = { fontSize: 16, lineHeight: 24, bg: "white", border: "1px solid black", shadow: "0 2px 4px #111" };
    const aStyle = { fontSize: 13, lineHeight: 19.5, bg: "rgb(170,187,204)", border: "4px solid #f00", shadow: "0 2px 4px rgb(170,170,170)" };
    const item = (id: string, style: ProbeNode["style"], height: number, x: number) => node(id, { comp: button, text: "申请退款", box: [x, 0, 100, height], style });
    const e = node("e", { children: [item("e-inside", eStyle, 24, 0), item("e-outside", eStyle, 24, 150)] });
    const a = node("a", { children: [node("toolbar", { children: [item("a-inside", aStyle, 30, 0)] }), item("a-outside", aStyle, 30, 150)] });
    const result = run(e, a, undefined, s);
    expect(result.findings.filter((f) => f.node === ".a-inside")).toEqual([expect.objectContaining({ rule: "compare.style.border", delta: 3 })]);
    expect(result.findings.filter((f) => f.node === ".a-outside")).toHaveLength(6);
  });

  it("caps each rule independently, keeps ids stable across limits and compacts the Agent text", () => {
    const group = (id: string, bg: string, width: number) => node(id, {
      children: Array.from({ length: 6 }, (_, i) => node(`${id}-${i}`, { comp: { name: `退款项-${i}` }, style: { bg }, box: [0, i * 30, width, 24] })),
    });
    const e = group("e", "white", 100), a = group("a", "black", 150);
    const result = run(e, a, { perRule: 2 });
    expect(result).toEqual(run(e, a, { perRule: 2 }));
    expect(result.more).toEqual({ "compare.style.bg": 4, "compare.size.width": 4 });
    expect(run(e, a, { layers: ["style"], perRule: 1 }).findings.map((f) => f.id)).toEqual([result.findings[0].id]);
    const text = compareText(result, { perRule: 1 });
    expect(text).toContain("基准 7 个节点，页面 7 个节点，配对 7 对；12 处问题。");
    expect(text).toContain("compare.style.bg\n  .a-0 错 black → white\n  另有 5 处");
    const hidden = run(e, a, { perRule: 0 });
    expect(hidden.findings).toEqual([]);
    expect(compareText(hidden)).toContain("compare.size.width\n  另有 6 处");
    expect(compareText(run(e, a, { layers: [] }))).toContain("没有发现问题");
  });

  it("pairs 5,000 repeated sibling components without building all possible pairs", () => {
    const wide = (id: string, reverse: boolean) => node(id, {
      children: Array.from({ length: 5_000 }, (_, i) => {
        const n = reverse ? 4_999 - i : i;
        return node(`${id}-${n}`, { comp: button, box: [n % 3 * 120, Math.floor(n / 3) * 30, 100, 24] });
      }),
    });
    const e = wide("e", false), a = wide("a", true);
    const start = performance.now();
    const result = run(e, a);
    expect(performance.now() - start).toBeLessThan(4_000);
    expect(result.pairs).toHaveLength(5_001);
    expect(result.pairs.every((p) => p.expected.slice(1) === p.actual.slice(1))).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it("compares 50,000 levels without using the call stack, even with data in the deepest node", () => {
    const deep = (id: string, text: string) => {
      let root = node(`${id}-last`, { comp: { name: "金额" }, text });
      for (let i = 1; i <= 50_000; i++) root = node(`${id}-${i}`, { comp: button, children: [root] });
      return root;
    };
    const result = run(deep("e", "123"), deep("a", "123456"));
    expect(result.nodes).toEqual({ expected: 50_001, actual: 50_001 });
    expect(result.pairs).toHaveLength(50_001);
    expect(result.findings).toEqual([]);
  });
});

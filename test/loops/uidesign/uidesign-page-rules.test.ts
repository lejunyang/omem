import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkProbe, pageCheckText } from "../../../src/loops/uidesign/check/page-rules.ts";
import type { Probe, ProbeNode, RuleId, Spec } from "../../../src/loops/uidesign/types.ts";

const spec = (): Spec => JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;
const node = (id: string, fields: Partial<ProbeNode> = {}): ProbeNode => ({
  id, sel: `.${id}`, tag: "div", box: [0, 0, 240, 96], style: {}, children: [], ...fields,
});
const probe = (root: ProbeNode, fields: Partial<Probe> = {}): Probe => ({
  url: "https://shop.example/refund/list", source: "browser", viewport: [1024, 768], dpr: 1, at: "2026-01-01T00:00:00Z", root, ...fields,
});
function check(rule: RuleId, root: ProbeNode, s = spec(), fields: Partial<Probe> = {}) {
  return checkProbe(probe(root, fields), s, { rules: [rule] }).findings;
}

function patternSpec() {
  const s = spec();
  s.rules.push({ id: "pattern-consistency", level: "warn" });
  s.tolerance.radius = 1;
  Object.assign(s.components.find((c) => c.kind === "custom")!.key!, { gap: 8, height: 96, width: 240, unused: 30 });
  return s;
}

const statCard = { name: "数据卡片", custom: true };

describe("page rules", () => {
  it("token-color: matches any theme and suggests near and far tokens for text, backgrounds, borders and shadows", () => {
    const root = node("refund", { style: { color: "#1677ff", bg: "white", border: "1px solid #d9d9d9", shadow: "0 1px 2px rgba(0, 0, 0, 0)" }, children: [
      node("dark-text", { text: "退款", style: { color: "rgba(255,255,255,.85)" } }),
      node("inherited", { text: "已处理", style: { color: "inherit", bg: "transparent" } }),
      node("only-transparent", { style: { color: "#abc0", bg: "rgba(255,0,0,0)", shadow: "none", border: "1px solid currentColor" } }),
      node("off-palette", { text: "待处理", src: "src/Refund.vue:27", style: {
        color: "#1678fe", bg: "red", border: "1px solid #dadada", shadow: "0 1px 2px #d9d9d9, 0 2px 4px #123456, 0 4px 6px #fedcba",
      } }),
    ] });
    const fs = check("token-color", root);
    expect(fs.map((f) => f.actual)).toEqual([
      "文字颜色：#1678fe", "背景色：red", "描边颜色：#dadada", "阴影颜色：#123456", "阴影颜色：#fedcba",
    ]);
    expect(fs[0]).toMatchObject({ layer: "rule", level: "error", status: "open", node: ".off-palette", file: "src/Refund.vue", line: 27, delta: 1 });
    expect(fs[0].fix).toContain("换成 token primary");
    expect(fs[1].fix).toContain("最近的 token");
    expect(fs[2].expected).toContain("border");
    expect(new Set(fs.map((f) => f.id)).size).toBe(fs.length);
  });

  it("skips a browser foreground inherited from an ancestor, but counts repeated sibling text colors separately", () => {
    const root = node("refund", { style: { color: "#087" }, children: [
      node("wrapper", { children: [node("inherited", { text: "处理中", style: { color: "rgb(0, 136, 119)" } })] }),
      node("one", { text: "同意", style: { color: "red" } }),
      node("two", { text: "拒绝", style: { color: "red" } }),
    ] });
    expect(check("token-color", root).map((f) => f.node)).toEqual([".refund", ".one", ".two"]);
    expect(check("token-color", root, spec(), { source: "figma" }).map((f) => f.node)).toEqual([".refund", ".inherited", ".one", ".two"]);
  });

  it("spacing-scale: rounds to half-pixels, accepts 0 and allow, checks gap and each padding side", () => {
    const s = spec();
    s.tokens.space.push(6.5);
    const root = node("refund", { style: { gap: 5.24, pad: [0, 1, 8.24, 14.26] }, children: [
      node("on-scale", { style: { gap: 6.26, pad: [4, 8, 16, 24] } }),
    ] });
    const fs = check("spacing-scale", root, s, { source: "server", url: "https://shop.example/summary" });
    expect(fs.map((f) => [f.actual, f.expected, f.delta])).toEqual([["间距 5.24px", "4px", 1], ["左内边距 14.26px", "16px", 1.5]]);
  });

  it("font-scale: only checks text, and compares line height to the exact font-size entry, not to other sizes", () => {
    const s = spec();
    s.tokens.font.lineHeight = { "14": 22, "16px": 24, "20": 1.5, caption: 18 };
    const root = node("refund", { style: { fontSize: 13, fontWeight: 450 }, children: [
      node("bad-type", { text: "退款", style: { fontSize: 13, fontWeight: 450, lineHeight: 18 } }),
      node("bad-leading", { text: "退款", style: { fontSize: 14, fontWeight: 500, lineHeight: 24 } }),
      node("good-leading", { text: "退款", style: { fontSize: 16, fontWeight: 600, lineHeight: 24 } }),
      node("unitless-token", { text: "退款", style: { fontSize: 20, lineHeight: 30 } }),
      node("missing-size-entry", { text: "退款", style: { fontSize: 12, lineHeight: 999 } }),
      node("whitespace", { text: " \n ", style: { fontSize: 13, fontWeight: 450 } }),
    ] });
    expect(check("font-scale", root, s).map((f) => [f.node, f.actual, f.expected])).toEqual([
      [".bad-type", "字号 13px", "12px"], [".bad-type", "字重 450", "400"], [".bad-leading", "行高 24px", "22px"],
    ]);
  });

  it("raw-control: matches the spec phrases for native tags, not recognized components, click wrappers or Figma", () => {
    const s = spec();
    s.components.push({ name: "Select", insteadOf: ["原生 select"] });
    const root = node("refund", { children: [
      node("button", { tag: "button" }), node("input", { tag: "input" }),
      node("select", { tag: "select" }), node("textarea", { tag: "textarea" }),
      node("acme-btn", { tag: "button", comp: { name: "Button" } }), node("wrapper"),
    ] });
    expect(check("raw-control", root, s).map((f) => [f.node, f.expected, f.level])).toEqual([
      [".button", "Button", "warn"], [".input", "Input", "warn"], [".select", "Select", "warn"], [".textarea", "Input", "warn"],
    ]);
    expect(check("raw-control", root, s, { source: "figma" })).toEqual([]);
    s.components = s.components.filter((c) => c.name === "Checkbox");
    expect(check("raw-control", root, s)).toEqual([]);
  });

  it("text-overflow: only reports a node explicitly marked clipped", () => {
    const s = spec();
    s.rules.push({ id: "text-overflow", level: "error" });
    const root = node("refund", { children: [node("cut", { clipped: true }), node("ellipsis", { clipped: false }), node("fits")] });
    expect(check("text-overflow", root, s).map((f) => f.node)).toEqual([".cut"]);
  });

  it("contrast: defaults to 4.5:1 on white and uses 3:1 at both exact large-text thresholds", () => {
    const s = spec();
    s.rules = [{ id: "contrast", level: "warn" }];
    const root = node("refund", { children: [
      node("small", { text: "退款", style: { color: "#888", fontSize: 23.99 } }),
      node("large", { text: "退款", style: { color: "#888", fontSize: 24 } }),
      node("bold", { text: "退款", style: { color: "#888", fontSize: 18.66, fontWeight: 700 } }),
      node("not-bold", { text: "退款", style: { color: "#888", fontSize: 18.66, fontWeight: 699 } }),
      node("not-large", { text: "退款", style: { color: "#888", fontSize: 18.65, fontWeight: 700 } }),
      node("still-low", { text: "退款", style: { color: "#aaa", fontSize: 24 } }),
      node("passes", { text: "退款", style: { color: "black" } }),
      node("not-text", { style: { color: "#aaa" } }),
    ] });
    const fs = check("contrast", root, s);
    expect(fs.map((f) => [f.node, f.expected])).toEqual([
      [".small", "至少 4.5:1"], [".not-bold", "至少 4.5:1"], [".not-large", "至少 4.5:1"], [".still-low", "至少 3:1"],
    ]);
    expect(fs[0].actual).toContain("3.54:1");
    s.rules[0].min = 3.5;
    expect(check("contrast", root, s).map((f) => f.node)).toEqual([".still-low"]);
  });

  it("contrast: composites all translucent fills, stops at an opaque fill, and blends translucent text", () => {
    const root = node("dark", { style: { bg: "#000", color: "white" }, children: [
      node("veil", { style: { bg: "rgba(255,255,255,.34)" }, children: [
        node("dark-enough", { text: "退款", style: { bg: "transparent", color: "inherit" } }),
        node("two-veils", { text: "退款", style: { bg: "rgba(255,255,255,.34)" } }),
        node("light-opaque", { text: "退款", style: { bg: "white", color: "black" } }),
      ] }),
      node("single-veil", { text: "退款", style: { bg: "rgba(255,255,255,.34)", color: "white" } }),
      node("alpha-text", { text: "退款", style: { bg: "white", color: "rgba(0,0,0,.2)" } }),
    ] });
    expect(check("contrast", root).map((f) => f.node)).toEqual([".two-veils", ".alpha-text"]);
  });

  it("pattern-consistency: compares radius, four padding values, gap and bounds with the right tolerances and finds nested text sizes", () => {
    const root = node("refund", { children: [
      node("almost", { comp: statCard, box: [0, 0, 238, 98], style: { radius: 9, pad: [14, 18, 16, 17], gap: 10 }, children: [
        node("wrap", { children: [node("title", { text: "待处理", style: { fontSize: 13 } }), node("value", { text: "128", style: { fontSize: 25 } })] }),
      ] }),
      node("off-pattern", { comp: statCard, box: [0, 0, 237, 99], text: "整块的文字", style: { fontSize: 14, radius: 10, pad: [13, 19, 13, 19], gap: 11 }, children: [
        node("no-text", { style: { fontSize: 24 } }),
      ] }),
      node("outside", { text: "已处理", style: { fontSize: 24 } }),
      node("library", { comp: { name: "数据卡片" } }),
      node("unknown-block", { comp: { name: "汇总栏", custom: true } }),
    ] });
    const fs = check("pattern-consistency", root, patternSpec());
    expect(fs.every((f) => f.node === ".off-pattern")).toBe(true);
    expect(fs.map((f) => [f.actual, f.expected, f.delta])).toEqual([
      ["圆角 10px", "8px", 2], ["间距 11px", "8px", 3], ["高度 99px", "96px", 3], ["宽度 237px", "240px", 3],
      ["上内边距 13px", "16px", 3], ["右内边距 19px", "16px", 3], ["下内边距 13px", "16px", 3], ["左内边距 19px", "16px", 3],
      ["子孙文字中未找到 titleSize 对应的字号", "14px", 1], ["子孙文字中未找到 valueSize 对应的字号", "24px", 1],
    ]);
  });
});

describe("page finding filters and text", () => {
  it("matches both URL path glob and selectors, including ancestors, without leaking the match to siblings", () => {
    const s = spec();
    s.exceptions = [
      { rule: "spacing-scale", page: "/refund/*", selector: ".timeline", reason: "时间轴刻度" },
      { rule: "font-scale", page: "/refund/**/detail", reason: "详情页的数字样式" },
      { rule: "token-color", file: "src/legacy/**", reason: "仅源码" },
    ];
    const style = { fontSize: 13, gap: 5, color: "#123456" };
    const root = node("refund", { children: [
      node("timeline", { style: { gap: 5 }, children: [node("tick", { text: "退款", style, src: "src/legacy/Refund.vue:12" })] }),
      node("sibling", { text: "退款", style }),
    ] });
    const rules = ["spacing-scale", "font-scale", "token-color"];
    const run = (url: string) => checkProbe(probe(root, { url }), s, { rules }).findings;
    expect(run("https://shop.example/refund/detail?filter=open#main").map((f) => [f.rule, f.node])).toEqual([
      ["token-color", ".tick"], ["token-color", ".sibling"], ["spacing-scale", ".sibling"],
    ]);
    expect(run("https://shop.example/refund/shop/detail").map((f) => f.rule)).toEqual(["spacing-scale", "token-color", "spacing-scale", "token-color", "spacing-scale"]);
    expect(run("https://shop.example/elsewhere/detail").filter((f) => f.rule === "font-scale")).toHaveLength(2);
  });

  it("matches selector-only exceptions, including an ancestor of a pattern reported on exit", () => {
    const s = patternSpec();
    s.exceptions = [
      { rule: "spacing-scale", selector: ".timeline", reason: "时间轴刻度" },
      { rule: "pattern-consistency", selector: ".timeline", reason: "时间轴无数据" },
    ];
    const root = node("timeline", { style: { gap: 5 }, children: [node("card", { comp: statCard, style: { gap: 5, radius: 8, pad: [16, 16, 16, 16] } })] });
    expect(checkProbe(probe(root), s)).toEqual({ nodes: 2, more: {}, findings: [] });
  });

  it("allows only matching override properties and values, on the node or under an ancestor", () => {
    const s = spec();
    s.components[0].overrides!.push({ where: ".refund-toolbar", props: {
      fontSize: 13, "font-weight": 450, "line-height": "20px", gap: "5px", padding: "5px 7px", "padding-top": 3,
      "background-color": "#123456", color: "red", "border-color": "#aabbcc", boxShadow: "0 1px 3px #777",
    } });
    s.tokens.font.lineHeight = { "13": 24 };
    const style: ProbeNode["style"] = {
      fontSize: 13, fontWeight: 450, lineHeight: 20, gap: 5, pad: [5, 7, 5, 7], bg: "rgb(18,52,86)", color: "#f00",
      border: "1px solid #abc", shadow: "0 1px 3px rgb(119, 119, 119)",
    };
    const root = node("refund", { children: [
      node("refund-toolbar", { style: { gap: 5 }, children: [
        node("acme-btn", { text: "退款", style, comp: { name: "Button" } }),
        node("changed", { text: "退款", style: { ...style, gap: 6, lineHeight: 21, pad: [3, 4, 4, 6], bg: "#234567", shadow: "0 2px 3px #777" } }),
      ] }),
      node("outside", { text: "退款", style }),
    ] });
    const { findings } = checkProbe(probe(root, { url: "/summary" }), s, { rules: ["token-color", "font-scale", "spacing-scale"] });
    expect(findings.map((f) => f.node)).not.toContain(".refund-toolbar");
    expect(findings.map((f) => f.node)).not.toContain(".acme-btn");
    expect(findings.filter((f) => f.node === ".changed").map((f) => f.actual)).toEqual([
      "背景色：#234567", "阴影颜色：#777", "间距 6px", "左内边距 6px", "行高 21px",
    ]);
    expect(findings.filter((f) => f.node === ".outside")).toHaveLength(12);
  });

  it("ignores off and unlisted rules, and only checks the requested active rules", () => {
    const s = spec();
    s.rules = [{ id: "contrast", level: "off" }, { id: "token-color", level: "warn" }, { id: "raw-control", level: "error" }];
    const root = node("refund", { tag: "button", text: "退款", style: { color: "#aaa", fontSize: 13, gap: 5 }, clipped: true });
    const p = probe(root);
    expect(checkProbe(p, s).findings.map((f) => f.rule)).toEqual(["raw-control", "token-color"]);
    expect(checkProbe(p, s, { rules: ["contrast", "token-color", "text-overflow"] }).findings.map((f) => f.rule)).toEqual(["token-color"]);
    expect(checkProbe(p, s, { rules: [] })).toEqual({ nodes: 1, more: {}, findings: [] });
  });

  it("leaves the library's own elements out of the color, spacing and font rules, but not what the page puts inside them", () => {
    const s = spec();
    s.libraryClasses = ["kit-"];
    const off = { color: "#aaa", bg: "red", fontSize: 13, gap: 5, pad: [5, 5, 5, 5] as [number, number, number, number] };
    const root = node("page", { sel: "#app", children: [
      // A component of the spec, by its classPrefix: itself and its parts.
      node("b", { sel: "#app > button.acme-btn.acme-btn-primary", tag: "button", text: "退款", comp: { name: "Button" }, style: off, children: [
        node("b-text", { sel: "#app > button.acme-btn.acme-btn-primary > span.acme-btn__text", text: "退款", style: off }),
      ] }),
      // A library element the spec does not list, by rules.yaml libraryClasses; what the page puts in it is the page's.
      node("pop", { sel: "#app > div.kit-popover:nth-of-type(2)", style: off, children: [
        node("slot", { sel: "#app > div.kit-popover:nth-of-type(2) > div.refund-tip", text: "说明", style: off }),
      ] }),
      // Only a whole prefix or one continued after - or _ counts.
      node("near", { sel: "#app > div.acme-btns", text: "按钮组", style: off }),
      node("second", { sel: "#app > div.wrap.acme-input_inner", text: "输入", style: off }),
    ] });
    const r = checkProbe(probe(root), s, { rules: ["token-color", "spacing-scale", "font-scale"] });
    expect([...new Set(r.findings.map((f) => f.node))]).toEqual(["#app > div.kit-popover:nth-of-type(2) > div.refund-tip", "#app > div.acme-btns"]);
    expect(r.library).toBe(4);
    expect(pageCheckText(r)).toContain("其中 4 个是组件库自己的元素，没有查颜色、间距和字号。");

    // The other rules still look at them.
    const faint = node("c", { sel: "#app > div.acme-input", text: "很浅的文字", style: off });
    expect(checkProbe(probe(faint), s, { rules: ["token-color", "contrast"] }).findings.map((f) => f.rule)).toEqual(["contrast"]);

    // A spec that names no prefix checks everything, and reports no count.
    const none = spec();
    for (const c of none.components) delete c.code?.classPrefix;
    const all = checkProbe(probe(node("b", { sel: "#app > button.acme-btn", text: "退款", style: off })), none, { rules: ["token-color"] });
    expect(all.findings.length).toBeGreaterThan(0);
    expect(all.library).toBeUndefined();
  });

  it("caps each rule independently, keeps stable ids, and folds counts again in the text", () => {
    const s = spec();
    s.rules.push({ id: "text-overflow", level: "error" });
    const root = node("refund", { children: Array.from({ length: 6 }, (_, i) => node(`item-${i}`, {
      text: "退款", style: { color: "red" }, clipped: i < 3,
    })) });
    const p = probe(root);
    const opts = { perRule: 2, rules: ["token-color", "text-overflow"] };
    const result = checkProbe(p, s, opts);
    expect(result).toEqual(checkProbe(p, s, opts));
    expect(checkProbe(p, s, { ...opts, perRule: 1 }).findings.map((f) => f.id)).toEqual(
      [result.findings[0].id, result.findings[1].id]);
    expect(result.findings.map((f) => f.rule)).toEqual(["token-color", "text-overflow", "token-color", "text-overflow"]);
    expect(result.more).toEqual({ "token-color": 4, "text-overflow": 1 });
    const text = pageCheckText(result, { header: "退款页", perRule: 1 });
    expect(text).toContain("退款页：查了 7 个节点，9 处问题。");
    expect(text).toMatch(/token-color\n  \.item-0 错 文字颜色：red → [^\n]+\n  另有 5 处/);
    expect(text).toMatch(/text-overflow\n  \.item-0 错 文字被裁掉 → [^\n]+\n  另有 2 处/);
    const hidden = checkProbe(p, s, { ...opts, perRule: 0 });
    expect(hidden.findings).toEqual([]);
    expect(pageCheckText(hidden)).toContain("token-color\n  另有 6 处");
    expect(pageCheckText(checkProbe(probe(node("empty")), s))).toBe("查了 1 个节点，没有发现问题。");
  });

  it("uses the default 50 findings per rule and handles 50,000 nested nodes in a few seconds", () => {
    const s = patternSpec();
    s.exceptions = [{ rule: "pattern-consistency", selector: ".not-present", reason: "测试未命中的祖先" }];
    const style: ProbeNode["style"] = { fontSize: 24, radius: 8, pad: [16, 16, 16, 16], gap: 8 };
    let root = node("last", { text: "128", style });
    for (let i = 1; i < 50_000; i++) root = node(`card-${i}`, { comp: statCard, style, children: [root] });
    const p = probe(root);
    const start = performance.now();
    const result = checkProbe(p, s);
    expect(result.nodes).toBe(50_000);
    expect(result.findings).toHaveLength(50);
    expect(result.more).toEqual({ "pattern-consistency": 49_949 });
    expect(performance.now() - start).toBeLessThan(4_000);
  });
});

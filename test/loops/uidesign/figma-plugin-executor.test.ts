import { describe, expect, it } from "vitest";
import { ANNOTATION_MARK, DRAFT_PAGE, LABEL_GROUP, clearMarks, describeChange, hexColor, instanceProps, runTask } from "../../../packages/figma-plugin/src/executor.ts";
import type { PluginAPI } from "../../../packages/figma-plugin/src/figma-api.d.ts";
import type { Task } from "../../../packages/figma-plugin/src/protocol.ts";
import * as host from "../../../src/loops/uidesign/canvas-layers.ts";

/** A fake of the part of Figma's API the executor uses: nodes are plain objects that remember what was set. */
type FakeNode = Record<string, any> & { id: string; type: string; name: string; children: FakeNode[]; parent: FakeNode | null };
function fakeFigma(opts: { components?: Record<string, string[]>; sets?: Record<string, Record<string, { type: string }>>; variables?: string[]; badFonts?: string[]; noAnnotations?: boolean } = {}) {
  let seq = 10;
  const calls: string[] = [];
  const node = (type: string, extra: Record<string, unknown> = {}): FakeNode => {
    const n: FakeNode = {
      id: `${seq++}:1`, type, name: type.toLowerCase(), x: 0, y: 0, width: 100, height: 100, visible: true, children: [], parent: null,
      ...(opts.noAnnotations ? {} : { annotations: [] }),
      resize(w: number, h: number) { n.width = w; n.height = h; },
      appendChild(c: FakeNode) { c.parent?.children.splice(c.parent.children.indexOf(c), 1); n.children.push(c); c.parent = n; },
      remove() { n.parent?.children.splice(n.parent.children.indexOf(n), 1); n.removed = true; },
      bound: {} as Record<string, string>,
      setBoundVariable(field: string, v: { id: string }) { n.bound[field] = v.id; },
      async exportAsync(s: { format: string }) { return s.format === "JSON_REST_V1" ? { document: { id: n.id, name: n.name, type: n.type, children: n.children.map((c) => ({ id: c.id, type: c.type, name: c.name })) } } : new Uint8Array([1, 2, 3]); },
      ...extra,
    };
    if (type === "TEXT") Object.defineProperty(n, "characters", {
      get: () => n._chars ?? "",
      set: (v: string) => { if (!n.fontName || !loaded.has(`${n.fontName.family}/${n.fontName.style}`)) throw new Error("font not loaded"); n._chars = v; },
    });
    nodes.set(n.id, n);
    return n;
  };
  const nodes = new Map<string, FakeNode>();
  const loaded = new Set<string>();
  const page = (name: string): FakeNode => {
    const p = node("PAGE");
    p.name = name;
    p.selection = [];
    p.loadAsync = async () => { calls.push(`load:${p.name}`); };
    p.findAll = (test: (n: FakeNode) => boolean) => { const out: FakeNode[] = []; const walk = (x: FakeNode) => { for (const c of x.children) { if (test(c)) out.push(c); walk(c); } }; walk(p); return out; };
    return p;
  };
  const first = page("页面 1");
  const doc = { name: "退款改造", children: [first] as FakeNode[] };
  const comp = (key: string, props: Record<string, { type: string }> = {}) => {
    const c = node("COMPONENT");
    c.name = key;
    c.createInstance = () => {
      const i = node("INSTANCE", { componentProperties: Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { ...v, value: "" }])) });
      i.setProperties = (p: Record<string, unknown>) => { i.props = { ...i.props, ...p }; };
      i.componentKey = key;
      return i;
    };
    return c;
  };
  const api = {
    root: doc,
    currentPage: first,
    fileKey: "FILEKEY1",
    async setCurrentPageAsync(p: FakeNode) { api.currentPage = p; },
    createPage() { const p = page("Page"); doc.children.push(p); return p; },
    createFrame: () => node("FRAME"),
    createText: () => node("TEXT"),
    createRectangle: () => node("RECTANGLE"),
    createEllipse: () => node("ELLIPSE"),
    createNodeFromSvg(svg: string) { if (!svg.startsWith("<svg")) throw new Error("not svg"); return node("FRAME", { name: "svg" }); },
    async importComponentByKeyAsync(key: string) { if (!opts.components?.[key]) throw new Error("not found"); return comp(key, Object.fromEntries((opts.components[key] ?? []).map((p) => [p, { type: "TEXT" }]))); },
    async importComponentSetByKeyAsync(key: string) {
      if (!opts.sets?.[key]) throw new Error("not found");
      const set = node("COMPONENT_SET");
      set.defaultVariant = comp(key, opts.sets[key]);
      return set;
    },
    async loadFontAsync(f: { family: string; style: string }) { if (opts.badFonts?.includes(f.family)) throw new Error("no font"); loaded.add(`${f.family}/${f.style}`); },
    async getNodeByIdAsync(id: string) { return nodes.get(id) ?? null; },
    commitUndo() { calls.push("undo"); },
    base64Encode: (b: Uint8Array) => Buffer.from(b).toString("base64"),
    notify() {},
    viewport: { scrollAndZoomIntoView() { calls.push("zoom"); } },
    variables: {
      async importVariableByKeyAsync(key: string) { if (!opts.variables?.includes(key)) throw new Error("no variable"); return { id: `VariableID:${key}`, key, name: key.toLowerCase() }; },
      async getVariableByIdAsync(id: string) { return { id, key: id, name: `name-of-${id}` }; },
      setBoundVariableForPaint(p: Record<string, unknown>, _f: string, v: { id: string }) { return { ...p, boundVariables: { color: { type: "VARIABLE_ALIAS", id: v.id } } }; },
    },
    clientStorage: { async getAsync() {}, async setAsync() {}, async deleteAsync() {} },
    showUI() {}, ui: { postMessage() {}, onmessage: undefined }, on() {}, closePlugin() {},
  };
  return { api: api as unknown as PluginAPI, fake: api, calls, nodes, first };
}
const task = (kind: Task["kind"], args: Record<string, unknown>): Task => ({ taskId: "t1", kind, args, expiresAt: Date.now() + 60_000, title: "t", runId: null, by: "owner" });
const never = async () => { throw new Error("不该问确认"); };

describe("Figma 插件的执行器", () => {
  it("和宿主用同样的页面名和分组名", () => {
    expect(DRAFT_PAGE).toBe(host.DRAFT_PAGE);
    expect(LABEL_GROUP).toBe(host.LABEL_GROUP);
  });

  it("画各类节点：默认建“AI 草稿”页，自动布局、文字、组件实例、变量、SVG，一步撤销", async () => {
    const f = fakeFigma({ sets: { CK_BUTTON: { "Type": { type: "VARIANT" }, "Label#1:2": { type: "TEXT" } } }, variables: ["VK_PRIMARY", "VK_S16"] });
    const r = await runTask(f.api, task("draw", { layers: [{
      type: "frame", name: "卡片", width: 320, height: 200, fill: { var: "VK_PRIMARY", value: "#1677ff" }, radius: 8,
      layout: { dir: "column", gap: { var: "VK_S16", value: 16 }, pad: [16, 16, 16, 16], align: "start" },
      children: [
        { type: "text", text: "退款详情", font: { size: 16, weight: 600 }, color: "#1f2328", sizing: { h: "fill" } },
        { type: "instance", component: { key: "CK_BUTTON", set: true, variant: { Type: "Primary" }, props: { text: "撤回申请" } } },
        { type: "svg", svg: "<svg viewBox='0 0 1 1'></svg>", name: "图标" },
        { type: "rect", width: 10, height: 10, stroke: { color: "#e6e6e6", weight: 1 } },
      ],
    }] }), never);
    expect(r.ok).toBe(true);
    const res = r.result!;
    expect(res).toMatchObject({ executed: true, page: { name: "AI 草稿" }, failed: [] });
    expect(f.fake.currentPage.name).toBe("AI 草稿");
    const card = f.nodes.get((res.created as { id: string }[])[0].id)!;
    expect(card.parent!.name).toBe("AI 草稿");
    expect(card).toMatchObject({ name: "卡片", width: 320, height: 200, layoutMode: "VERTICAL", itemSpacing: 16, paddingTop: 16, counterAxisAlignItems: "MIN", cornerRadius: 8 });
    expect(card.fills[0].boundVariables.color.id).toBe("VariableID:VK_PRIMARY");
    expect(card.bound).toEqual({ itemSpacing: "VariableID:VK_S16" });
    const [text, inst, svg, rect] = card.children;
    expect(text).toMatchObject({ characters: "退款详情", fontName: { family: "Inter", style: "Semi Bold" }, fontSize: 16, layoutSizingHorizontal: "FILL" });
    expect(inst.props).toEqual({ Type: "Primary", "Label#1:2": "撤回申请" });
    expect(svg.name).toBe("图标");
    expect(rect.strokes).toHaveLength(1);
    expect(f.calls.filter((c) => c === "undo")).toHaveLength(2);
    expect((res.readback as unknown[]).length).toBe(1);
  });

  it("失败的节点记原因、其余照画：字体装不上退回 Inter，组件 key 不存在，SVG 读不了，变量导入不了用写死的值", async () => {
    const f = fakeFigma({ badFonts: ["思源黑体"] });
    const r = await runTask(f.api, task("draw", { layers: [
      { type: "text", text: "标题", font: { family: "思源黑体" } },
      { type: "instance", name: "按钮", component: { key: "NOPE" } },
      { type: "svg", svg: "oops", name: "坏图" },
      { type: "rect", width: 10, height: 10, fill: { var: "VK_NONE", value: "#ff0000" } },
    ] }), never);
    const res = r.result!;
    expect((res.created as unknown[]).length).toBe(2);
    const reasons = (res.failed as { path: string; reason: string }[]).map((x) => `${x.path}：${x.reason}`).join("\n");
    expect(reasons).toContain("按钮：组件 key NOPE 不存在");
    expect(reasons).toContain("坏图：SVG 读不了");
    expect(reasons).toContain("变量 VK_NONE 导入不了");
    expect(reasons).toContain("字体 思源黑体 Regular 装不上，用了 Inter Regular");
    const rect = f.nodes.get((res.created as { id: string }[])[1].id)!;
    expect(rect.fills[0].color).toEqual(hexColor("#ff0000").color);
  });

  it("改已有图层先要确认：不执行时什么都不改", async () => {
    const f = fakeFigma();
    const title = f.fake.createText();
    title.fontName = { family: "Inter", style: "Regular" };
    await f.api.loadFontAsync({ family: "Inter", style: "Regular" });
    title.characters = "旧标题";
    title.name = "标题";
    f.first.appendChild(title);
    const change = { changes: [{ node: title.id, set: { text: "新标题", opacity: 0.5 }, why: "按走查改" }, { node: "999:9", set: { visible: false } }], layers: [] };
    let asked: unknown;
    const no = await runTask(f.api, task("draw", change), async (items) => { asked = items; return "no"; });
    expect(asked).toEqual([
      { node: title.id, name: "标题", page: "页面 1", what: ["文字改成「新标题」", "不透明度改成 0.5"], why: "按走查改" },
      { node: "999:9", name: "（找不到）", page: "?", what: ["隐藏"], missing: true },
    ]);
    expect(no.result).toMatchObject({ executed: false, confirmed: false, declined: true });
    expect(title.characters).toBe("旧标题");
    expect(f.calls).not.toContain("undo");
    const timeout = await runTask(f.api, task("draw", change), async () => "timeout");
    expect(timeout.result).toMatchObject({ executed: false, declined: false });
    const yes = await runTask(f.api, task("draw", change), async () => "yes");
    expect(yes.result).toMatchObject({ executed: true, confirmed: true, changed: [{ id: title.id, name: "标题" }] });
    expect(title.characters).toBe("新标题");
    expect(title.opacity).toBe(0.5);
  });

  it("读选中：REST 形状的 JSON、绑定变量的名字、可选渲染图", async () => {
    const f = fakeFigma();
    const frame = f.fake.createFrame();
    frame.name = "退款详情";
    frame.exportAsync = async (s: { format: string }) => s.format === "JSON_REST_V1" ? { document: { id: frame.id, type: "FRAME", name: "退款详情", fills: [{ type: "SOLID", boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1" } } }] } } : new Uint8Array([9]);
    f.first.selection = [frame];
    const r = await runTask(f.api, task("selection", { render: true }), never);
    expect(r.result).toMatchObject({ fileKey: "FILEKEY1", fileName: "退款改造", nodes: [{ id: frame.id }], variables: { "VariableID:1": "name-of-VariableID:1" }, images: [{ id: frame.id, png: "CQ==" }] });
  });

  it("标注：能标的用 Figma 的标注，不能的画成“omem 标注”分组里的标签，清掉时两样都清", async () => {
    const f = fakeFigma();
    const a = f.fake.createFrame(); f.first.appendChild(a);
    const r = await runTask(f.api, task("annotate", { items: [{ node: a.id, text: "字号不在规范里" }, { node: "404:1", text: "x" }] }), never);
    expect(r.result).toMatchObject({ annotated: 1, labeled: 0, missing: ["404:1"] });
    expect(a.annotations[0].labelMarkdown).toBe(`${ANNOTATION_MARK} 1. 字号不在规范里`);

    const g = fakeFigma({ noAnnotations: true });
    const b = g.fake.createRectangle(); b.x = 40; b.y = 20; g.first.appendChild(b);
    const r2 = await runTask(g.api, task("annotate", { items: [{ node: b.id, text: "颜色不对", level: "error" }] }), never);
    expect(r2.result).toMatchObject({ annotated: 0, labeled: 1 });
    const group = g.first.children.find((n: FakeNode) => n.name === LABEL_GROUP)!;
    expect(group.children[0]).toMatchObject({ x: 144, y: 20 });
    expect(clearMarks(g.api)).toBe(1);
    expect(g.first.children.some((n: FakeNode) => n.name === LABEL_GROUP)).toBe(false);
    expect(clearMarks(f.api)).toBe(1);
    expect(a.annotations).toEqual([]);
  });

  it("组件属性按人写的名字对上：text 是第一个文字属性", () => {
    expect(instanceProps({ "Label#1:2": { type: "TEXT" }, "Icon#3:4": { type: "BOOLEAN" }, Size: { type: "VARIANT" } }, { text: "好", Icon: false, Size: "L", Nope: "x" }))
      .toEqual({ props: { "Label#1:2": "好", "Icon#3:4": false, Size: "L" }, unknown: ["Nope"] });
    expect(describeChange({ node: "1:2", set: { fill: { var: "VK" }, pad: [8, 8, 8, 8] } })).toEqual(["填充改成 变量 VK", "内边距改成 8 8 8 8"]);
  });
});

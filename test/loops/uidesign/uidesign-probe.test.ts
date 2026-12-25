import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { openAlerts } from "../../../src/kernel/base/diagnostics/health.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setToolResolverForTests } from "../../../src/core/tools.ts";
import { OWNER } from "../../../src/core/users.ts";
import {
  collectProbe, compMatchers, isClipped, isWrapper, matchComp, normalizeSrc, probeExpression, segmentFor, stableClasses, styleOf,
  type CollectOptions, type CollectResult,
} from "../../../src/loops/uidesign/probe/collect.ts";
import { captureUrl, NO_PROBE, ProbeError, probeFromResult, resolveServerUrl, sceneCaptureFor, setProbeBrowserForTests, type ProbeBrowserInput } from "../../../src/loops/uidesign/probe/server.ts";
import { probeInfo, readProbe } from "../../../src/loops/uidesign/probe/store.ts";
import type { ProbeNode, Spec } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

// ---- a small fake page: enough DOM for the page script, so the source the host sends is what runs ----

type El = {
  tag: string; attrs?: Record<string, string>; text?: string; rect: [number, number, number, number]; style?: Record<string, string>;
  kids?: El[]; scroll?: [number, number]; client?: [number, number]; shadow?: El[];
};
const DEFAULT_STYLE: Record<string, string> = {
  display: "block", visibility: "visible", opacity: "1", overflow: "visible", overflowX: "visible", overflowY: "visible", color: "rgb(0, 0, 0)",
  backgroundColor: "rgba(0, 0, 0, 0)", fontSize: "14px", fontWeight: "400", lineHeight: "normal", paddingTop: "0px", paddingRight: "0px",
  paddingBottom: "0px", paddingLeft: "0px", borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px",
  borderTopStyle: "none", borderRightStyle: "none", borderBottomStyle: "none", borderLeftStyle: "none", borderTopLeftRadius: "0px",
  boxShadow: "none", textOverflow: "clip", flexDirection: "row", rowGap: "normal", columnGap: "normal", alignItems: "normal", justifyContent: "normal",
};

function fakePage(body: El, opts: { title?: string } = {}) {
  const all: any[] = [];
  const styles = new Map<any, Record<string, string>>();
  const doc: any = {
    title: opts.title ?? "示例商城",
    querySelectorAll: (sel: string) => (sel.startsWith("#") ? all.filter((e) => e.getAttribute("id") === sel.slice(1)) : []),
    querySelector: (sel: string) => (sel === "body" ? doc.body : sel.startsWith("#") ? all.find((e) => e.getAttribute("id") === sel.slice(1)) ?? null : sel.startsWith(".") ? all.find((e) => e.classList.contains(sel.slice(1))) ?? null : null),
  };
  const win: any = {
    location: { href: "http://localhost:5173/orders" }, innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2, scrollX: 0, scrollY: 100,
    getComputedStyle: (el: any) => styles.get(el),
  };
  doc.defaultView = win;
  const make = (spec: El, parent: any, holder: any): any => {
    const cls = (spec.attrs?.class ?? "").split(/\s+/).filter(Boolean);
    const classList: any = Object.assign([...cls], { contains: (c: string) => cls.includes(c) });
    const el: any = {
      nodeType: 1, tagName: spec.tag.toUpperCase(), classList, parentElement: parent, parentNode: holder ?? parent, ownerDocument: doc,
      getAttribute: (n: string) => spec.attrs?.[n] ?? null,
      getRootNode: () => (holder && holder.host ? holder : doc),
      getBoundingClientRect: () => ({ left: spec.rect[0], top: spec.rect[1], width: spec.rect[2], height: spec.rect[3] }),
      scrollWidth: spec.scroll?.[0] ?? spec.rect[2], scrollHeight: spec.scroll?.[1] ?? spec.rect[3],
      clientWidth: spec.client?.[0] ?? spec.rect[2], clientHeight: spec.client?.[1] ?? spec.rect[3],
    };
    styles.set(el, { ...DEFAULT_STYLE, ...spec.style });
    all.push(el);
    el.children = (spec.kids ?? []).map((k) => make(k, el, null));
    el.childNodes = [...(spec.text ? [{ nodeType: 3, data: spec.text }] : []), ...el.children];
    if (spec.shadow) {
      const root: any = { host: el, querySelectorAll: () => [] };
      root.children = spec.shadow.map((k) => make(k, null, root));
      el.shadowRoot = root;
    }
    return el;
  };
  doc.body = make(body, null, doc);
  doc.children = [doc.body];
  return { doc, win };
}

/** Run the page script the way the host does: its source text, evaluated in the (fake) page. */
function runInPage(body: El, opts: CollectOptions = {}): CollectResult {
  const { doc, win } = fakePage(body);
  return new Function("document", "window", `return ${probeExpression(opts)}`)(doc, win);
}

const SPEC = {
  components: [
    { name: "Button", code: { classPrefix: "acme-btn" }, variants: { Type: { Primary: { prop: "type", value: "primary", class: "acme-btn-primary" } } } },
    { name: "数据卡片", kind: "custom", code: { path: "src/blocks/StatCard" } },
  ],
} as unknown as Spec;

const PAGE: El = {
  tag: "body", rect: [0, -100, 1440, 2000],
  kids: [
    {
      tag: "div", attrs: { class: "page" }, rect: [0, -100, 1440, 400],
      kids: [{
        tag: "div", attrs: { class: "toolbar css-1x9k2ab" }, rect: [10, -80, 600, 48], style: { paddingTop: "8px", paddingRight: "8px", paddingBottom: "8px", paddingLeft: "8px", display: "flex", columnGap: "12px", alignItems: "center" },
        kids: [
          { tag: "button", attrs: { class: "acme-btn acme-btn-primary", "data-insp-path": "src/pages/Orders.vue:42:7" }, text: "提交", rect: [18, -72, 64, 32], style: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(22, 119, 255)", borderTopLeftRadius: "6px" } },
          { tag: "span", attrs: { class: "label" }, text: "  一段 很长的   退款说明  ", rect: [94, -72, 80, 32], style: { display: "inline-block", overflowX: "hidden", overflowY: "hidden" }, scroll: [200, 32] },
          { tag: "span", attrs: { class: "label" }, text: "有省略号的说明", rect: [180, -72, 80, 32], style: { display: "inline-block", overflowX: "hidden", textOverflow: "ellipsis" }, scroll: [200, 32] },
        ],
      }],
    },
    { tag: "div", attrs: { class: "gone" }, text: "看不见", rect: [0, 0, 100, 20], style: { display: "none" } },
    { tag: "div", attrs: { class: "faded" }, text: "透明", rect: [0, 0, 100, 20], style: { opacity: "0" } },
    { tag: "div", attrs: { class: "zero" }, text: "没有尺寸", rect: [0, 0, 0, 0], style: { overflow: "hidden" } },
    { tag: "section", attrs: { class: "stat-card" }, rect: [10, 320, 300, 120], style: { backgroundColor: "rgb(255, 255, 255)" }, kids: [{ tag: "p", text: "退款金额", rect: [26, 336, 268, 20] }] },
    { tag: "ul", attrs: { id: "main" }, rect: [10, 460, 600, 90], kids: [0, 1, 2].map((i) => ({ tag: "li", text: `第 ${i + 1} 单`, rect: [10, 460 + i * 30, 600, 30] as [number, number, number, number] })) },
    { tag: "acme-panel", rect: [10, 560, 600, 50], shadow: [{ tag: "div", attrs: { class: "inner" }, text: "影子里的字", rect: [10, 560, 600, 50], style: { backgroundColor: "rgb(240, 240, 240)" } }] },
  ],
};

const find = (n: ProbeNode, pred: (x: ProbeNode) => boolean): ProbeNode | undefined => pred(n) ? n : n.children.map((c) => find(c, pred)).find(Boolean);

describe("采集脚本的纯函数", () => {
  it("稳定的类名：去掉生成的哈希类，最多三个", () => {
    expect(stableClasses(["toolbar", "css-1x9k2ab", "Card_title__a3f9k", "abc123de", "h2", "col-6", "a", "b"])).toEqual(["toolbar", "h2", "col-6"]);
  });
  it("选择器的一段：唯一 id 和 data-testid 是锚点，同类兄弟加 nth-of-type", () => {
    expect(segmentFor({ tag: "div", id: "main", idUnique: true, classes: [], nth: 1, sameMatch: 1 })).toEqual({ seg: "#main", anchor: true });
    expect(segmentFor({ tag: "div", id: "main", idUnique: false, classes: ["x"], nth: 2, sameMatch: 1 })).toEqual({ seg: "div.x", anchor: false });
    expect(segmentFor({ tag: "button", testId: 'save"it', classes: [], nth: 1, sameMatch: 1 }).seg).toBe('[data-testid="save\\"it"]');
    expect(segmentFor({ tag: "li", classes: [], nth: 3, sameMatch: 3 }).seg).toBe("li:nth-of-type(3)");
  });
  it("源码位置：去掉列号", () => {
    expect(normalizeSrc("src/a.vue:12:5")).toBe("src/a.vue:12");
    expect(normalizeSrc("src/a.vue:12")).toBe("src/a.vue:12");
    expect(normalizeSrc("src/a.vue")).toBe("src/a.vue");
    expect(normalizeSrc("")).toBeUndefined();
  });
  it("文字被裁：溢出且被藏起来、没有省略号", () => {
    const base = { hasText: true, display: "block", sw: 200, cw: 80, sh: 20, ch: 20, ox: "hidden", oy: "hidden", textOverflow: "clip" };
    expect(isClipped(base)).toBe(true);
    expect(isClipped({ ...base, textOverflow: "ellipsis" })).toBe(false);
    expect(isClipped({ ...base, ox: "visible" })).toBe(false);
    expect(isClipped({ ...base, display: "inline" })).toBe(false);
    expect(isClipped({ ...base, sw: 80, sh: 60 })).toBe(true);
    expect(isClipped({ ...base, sw: 80, sh: 60, lineClamp: "2" })).toBe(false);
    expect(isClipped({ ...base, hasText: false })).toBe(false);
  });
  it("认组件和变体：类名前缀、自有块的类名或 data 属性", () => {
    const m = compMatchers(SPEC);
    expect(m[1]).toMatchObject({ name: "数据卡片", custom: true, classes: ["stat-card", "StatCard", "statCard"] });
    expect(matchComp(["acme-btn", "acme-btn-primary"], {}, m)).toEqual({ name: "Button", variants: { Type: "Primary" } });
    expect(matchComp(["acme-btn-icon"], {}, m)).toBeUndefined();
    expect(matchComp([], { "data-comp": "StatCard" }, m)).toEqual({ name: "数据卡片", custom: true });
    expect(compMatchers(null)).toEqual([]);
  });
  it("样式：只留有意义的值，flex 带方向和间距", () => {
    const s = styleOf({ ...DEFAULT_STYLE, display: "flex", flexDirection: "column", rowGap: "8px", paddingLeft: "4px", backgroundColor: "rgb(1, 2, 3)" }, "rgb(0, 0, 0)", false);
    expect(s).toEqual({ bg: "rgb(1, 2, 3)", dir: "column", gap: 8, pad: [0, 0, 0, 4] });
    expect(styleOf({ ...DEFAULT_STYLE, fontSize: "16px", lineHeight: "24px" }, "rgb(0, 0, 0)", true)).toEqual({ color: "rgb(0, 0, 0)", fontSize: 16, fontWeight: 400, lineHeight: 24 });
  });
  it("包装元素：没有自己的样式、文字、组件和源码位置才折", () => {
    expect(isWrapper({ tag: "div", style: {} })).toBe(true);
    expect(isWrapper({ tag: "div", style: { pad: [1, 0, 0, 0] } })).toBe(false);
    expect(isWrapper({ tag: "div", text: "x", style: {} })).toBe(false);
    expect(isWrapper({ tag: "button", style: {} })).toBe(false);
  });
});

describe("在页面里采集（宿主发的源码文本）", () => {
  it("读成树：折掉包装、跳过看不见的、认组件、带源码位置和被裁的文字", () => {
    const r = runInPage(PAGE, { components: compMatchers(SPEC) });
    if (!r.ok) throw new Error(r.error);
    expect(r).toMatchObject({ url: "http://localhost:5173/orders", title: "示例商城", viewport: [1440, 900], dpr: 2, truncated: false });
    const root = r.root;
    expect(root.box).toEqual([0, 0, 1440, 2000]);
    // div.page has no style of its own and one child: the toolbar takes its place under body.
    const toolbar = root.children[0];
    expect(toolbar.sel).toBe("body > div.page > div.toolbar");
    expect(toolbar.box).toEqual([10, 20, 600, 48]);
    expect(toolbar.style).toMatchObject({ dir: "row", gap: 12, align: "center", pad: [8, 8, 8, 8] });
    const button = toolbar.children[0];
    expect(button).toMatchObject({ tag: "button", text: "提交", comp: { name: "Button", variants: { Type: "Primary" } }, src: "src/pages/Orders.vue:42", box: [0, 0, 64, 32] });
    expect(button.style).toMatchObject({ bg: "rgb(22, 119, 255)", radius: 6, color: "rgb(255, 255, 255)", fontSize: 14 });
    const [, clipped, ellipsis] = toolbar.children;
    expect(clipped).toMatchObject({ text: "一段 很长的 退款说明", clipped: true, sel: "body > div.page > div.toolbar > span.label:nth-of-type(1)" });
    expect(ellipsis.clipped).toBeUndefined();
    expect(find(root, (n) => ["看不见", "透明", "没有尺寸"].includes(n.text ?? ""))).toBeUndefined();
    expect(find(root, (n) => n.tag === "section")).toMatchObject({ comp: { name: "数据卡片", custom: true }, sel: "body > section.stat-card" });
    const items = find(root, (n) => n.tag === "ul")!;
    expect(items.sel).toBe("#main");
    expect(items.children.map((c) => c.sel)).toEqual(["#main > li:nth-of-type(1)", "#main > li:nth-of-type(2)", "#main > li:nth-of-type(3)"]);
    expect(items.children[1].box).toEqual([0, 30, 600, 30]);
    const inner = find(root, (n) => n.text === "影子里的字")!;
    expect(inner.sel).toBe("body > acme-panel >>> div.inner");
    expect(new Set(JSON.stringify(root).match(/"id":"n\d+"/g)).size).toBe(r.nodes);
  });

  it("超过节点上限时截断并说明", () => {
    const r = runInPage(PAGE, { maxNodes: 3 });
    if (!r.ok) throw new Error(r.error);
    expect(r.truncated).toBe(true);
    expect(r.notes.join()).toContain("只读了前 3 个元素");
    expect(JSON.stringify(r.root)).toContain('"more"');
  });

  it("给选择器只采一块；没有这一块时说清楚", () => {
    const r = runInPage(PAGE, { selector: "#main" });
    expect(r.ok && r.root.tag).toBe("ul");
    expect(r.ok && r.root.box).toEqual([10, 560, 600, 90]);
    const none = runInPage(PAGE, { selector: "#nope" });
    expect(none).toMatchObject({ ok: false, error: "页面上没有 #nope" });
  });

  it("源码文本只用自己的参数（宿主能直接发进页面）", () => {
    const expr = probeExpression({});
    expect(expr).not.toMatch(/__name|__vite|import\(/);
    expect(() => new Function(`return ${expr}`)).not.toThrow();
    // Run in-process too: the module's own default parts give the same tree.
    const { doc, win } = fakePage(PAGE);
    const g = globalThis as any;
    const saved = [g.document, g.window];
    g.document = doc;
    g.window = win;
    try {
      const direct = collectProbe({ components: compMatchers(SPEC) });
      const sent = runInPage(PAGE, { components: compMatchers(SPEC) });
      expect(JSON.stringify(direct)).toBe(JSON.stringify(sent));
    } finally {
      [g.document, g.window] = saved;
    }
  });
});

// ---- the host's headless browser -------------------------------------------------------------------

const okResult = (over: Partial<Extract<CollectResult, { ok: true }>> = {}): CollectResult => ({
  ok: true, url: "http://localhost:5173/orders", title: "", viewport: [1280, 800], dpr: 1, nodes: 1, truncated: false, notes: [],
  root: { id: "n1", sel: "body", tag: "body", box: [0, 0, 1280, 800], style: {}, children: [] }, ...over,
});

describe("宿主的无界面快照", () => {
  afterEach(() => {
    setProbeBrowserForTests(null);
    setToolResolverForTests(null);
  });

  it("地址只允许预览和本机开发服务", async () => {
    const app = await testApp();
    await expect(resolveServerUrl(app, "https://shop.example.com/orders", OWNER)).rejects.toMatchObject({ fault: "url", status: 400 });
    await expect(resolveServerUrl(app, "http://localhost:5173/orders?x=1", OWNER)).resolves.toEqual({ url: "http://localhost:5173/orders?x=1", spaceId: null, previewId: null });
    await expect(resolveServerUrl(app, "http://localhost:5173/", null)).resolves.toMatchObject({ spaceId: null });
    await expect(resolveServerUrl(app, "http://localhost:5173/", "u_xiaowang")).rejects.toMatchObject({ status: 403 });
    await expect(resolveServerUrl(app, `http://127.0.0.1:${app.config.port}/`, OWNER)).rejects.toThrow("omem 自己的端口");
    await expect(resolveServerUrl(app, "/pv/pvnope/orders", OWNER)).rejects.toMatchObject({ status: 404 });
    await expect(resolveServerUrl(app, "/orders", OWNER)).rejects.toThrow("/pv/<预览>/");
    await expect(resolveServerUrl(app, "http://user:pw@localhost:5173/", OWNER)).rejects.toMatchObject({ fault: "url" });
  });

  it("打开、跑脚本、截图，交回 server 来源的快照", async () => {
    const app = await testApp();
    const seen: ProbeBrowserInput[] = [];
    setProbeBrowserForTests(async (input) => {
      seen.push(input);
      return { value: okResult({ notes: ["跨域的 iframe 只记了占位节点，里面没有读"] }), png: new Uint8Array([137, 80, 78, 71]) };
    });
    const c = await captureUrl(app, "http://localhost:5173/orders", { viewport: [1280, 800], scene: "empty", spec: SPEC, selector: "#main" });
    expect(seen[0]).toMatchObject({ url: "http://localhost:5173/orders", viewport: [1280, 800] });
    expect(seen[0].expression).toContain('"selector":"#main"');
    expect(seen[0].expression).toContain('"acme-btn"');
    expect(c.probe).toMatchObject({ source: "server", url: "http://localhost:5173/orders", scene: "empty", viewport: [1280, 800], note: "跨域的 iframe 只记了占位节点，里面没有读" });
    expect(c.shot?.name).toMatch(/^probe-localhost_5173-\d{14}\.png$/);
  });

  it("脚本出错、页面打不开、超时都给出原因", async () => {
    const app = await testApp();
    setProbeBrowserForTests(async () => ({ value: { ok: false, url: "", error: "页面上没有 #main" }, png: null }));
    await expect(captureUrl(app, "http://localhost:5173/")).rejects.toMatchObject({ fault: "script", message: "页面上没有 #main" });
    setProbeBrowserForTests(async () => ({ value: undefined, png: null }));
    await expect(captureUrl(app, "http://localhost:5173/")).rejects.toThrow("没有交回页面树");
    setProbeBrowserForTests(async () => { throw new ProbeError("open", 502, "打开 http://localhost:5173/ 返回 500"); });
    await expect(captureUrl(app, "http://localhost:5173/")).rejects.toMatchObject({ fault: "open" });
    let aborted = false;
    setProbeBrowserForTests(({ signal }) => new Promise(() => signal.addEventListener("abort", () => (aborted = true))));
    await expect(captureUrl(app, "http://localhost:5173/", { timeoutMs: 30 })).rejects.toMatchObject({ fault: "timeout", status: 504 });
    expect(aborted).toBe(true);
  });

  it("没装 aad：明确报错，服务状态只提醒一次，能用了就收回", async () => {
    const app = await testApp();
    setToolResolverForTests(() => null);
    await expect(captureUrl(app, "http://localhost:5173/")).rejects.toMatchObject({ fault: "no-aad", message: NO_PROBE });
    const first = (await openAlerts(app))["page-probe"];
    expect(first).toBeTruthy();
    await expect(captureUrl(app, "http://localhost:5173/")).rejects.toMatchObject({ fault: "no-aad" });
    expect((await openAlerts(app))["page-probe"]).toEqual(first);
    setProbeBrowserForTests(async () => ({ value: okResult(), png: null }));
    await captureUrl(app, "http://localhost:5173/");
    expect((await openAlerts(app))["page-probe"]).toBeUndefined();
  });

  it("原型的注册点：没有原型或规范时照样采，带上场景", async () => {
    const app = await testApp();
    setProbeBrowserForTests(async () => ({ value: okResult(), png: new Uint8Array([1]) }));
    const got = await sceneCaptureFor(app)("http://localhost:5173/orders?__mock=empty", { scene: "empty", protoId: "udpnope", version: 1 });
    expect(got.probe?.scene).toBe("empty");
    expect(got.shot?.data).toEqual(new Uint8Array([1]));
  });

  it("probeFromResult 拒绝不完整的树", () => {
    expect(() => probeFromResult({ ok: true, root: { children: "x" } }, "browser", "http://a.test/")).toThrow("不完整");
  });
});

describe("uidesign_probe 工具", () => {
  afterEach(() => setProbeBrowserForTests(null));

  it("via=server：存下快照，返回句柄、节点数和认出的组件", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    const root: ProbeNode = { id: "n1", sel: "body", tag: "body", box: [0, 0, 1440, 900], style: {}, children: [
      { id: "n2", sel: "button.acme-btn", tag: "button", comp: { name: "Button" }, box: [0, 0, 64, 32], style: {}, children: [] }] };
    setProbeBrowserForTests(async () => ({ value: okResult({ root, nodes: 2 }), png: new Uint8Array([1, 2]) }));
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: new Set(["uidesign_probe"]), actor: "agent", role: "assistant" } as ToolContext;
    const r = await callTool(ctx, "uidesign_probe", { target: "http://localhost:5173/orders", via: "server" }) as { isError?: boolean; text: string };
    expect(r.isError).toBeFalsy();
    const text = r.text;
    const handle = /页面快照 (prb\w+)/.exec(text)?.[1];
    expect(handle).toBeTruthy();
    expect(text).toContain("2 个节点");
    expect(text).toContain("Button ×1");
    expect(text).toContain(`uidesign_check(probe="${handle}")`);
    expect(probeInfo(app, handle!)).toMatchObject({ space: "shop" });
    expect(readProbe(app, handle!)?.source).toBe("server");
  });

  it("原型 id 和不允许的地址都说清楚", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    const ctx = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: new Set(["uidesign_probe"]), actor: "agent", role: "assistant" } as ToolContext;
    expect(await callTool(ctx, "uidesign_probe", { target: "udp0abc123def456" })).toMatchObject({ isError: true, text: expect.stringContaining("没有这个原型") });
    expect(await callTool(ctx, "uidesign_probe", { target: "https://shop.example.com/", via: "server" })).toMatchObject({ isError: true, text: expect.stringContaining("via=browser") });
    expect(await callTool(ctx, "uidesign_probe", { target: "https://shop.example.com/", via: "browser" })).toMatchObject({ isError: true, text: expect.stringContaining("浏览器没连上") });
  });
});

/**
 * What the plugin does with a task from omem, against a Figma API passed in (the real `figma` in
 * code.ts, a fake one in the tests). Declarative only: a layer description becomes nodes; nothing
 * omem sends is run as code.
 *
 * - draw: layers (frames, texts, shapes, component instances by key, inline SVG; colors and numbers
 *   written out or bound to variables by key) on a page (“AI 草稿” by default), one undo step; a node
 *   that cannot be made is noted and the rest are drawn. Changes to existing layers are listed for the
 *   designer first (`confirm`) and only made when they say yes.
 * - selection / read: the nodes as Figma's REST-shaped JSON, the bound variables' names, optional PNGs.
 * - annotate: Figma annotations on the nodes, or numbered labels in an “omem 标注” group.
 */
import type { CanvasChange, CanvasDraw, CanvasLayer, CanvasNumber, CanvasPaint } from "../../../src/loops/uidesign/canvas-layers.ts";
import type { BaseNode, ComponentNode, ComponentSetNode, FontName, PageNode, PluginAPI, SceneNode, SolidPaint, Variable } from "./figma-api.d.ts";
import type { ChangeItem, Task, TaskResult } from "./protocol.ts";

/** The same names as the host's (src/loops/uidesign/canvas-layers.ts); kept here so the bundle does not take zod in. */
export const DRAFT_PAGE = "AI 草稿";
export const LABEL_GROUP = "omem 标注";
export const ANNOTATION_MARK = "omem ·";
const FALLBACK_FONT: FontName = { family: "Inter", style: "Regular" };
const WEIGHT_STYLE: Record<number, string> = { 100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black" };

export type Confirm = (items: ChangeItem[]) => Promise<"yes" | "no" | "timeout">;
type Failure = { path: string; reason: string };
type Ctx = { api: PluginAPI; failed: Failure[]; notes: Set<string>; fonts: Map<string, FontName | null>; vars: Map<string, Variable | null>; comps: Map<string, ComponentNode | ComponentSetNode | null> };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** `#rgb`, `#rrggbb` or `#rrggbbaa` as Figma's 0–1 color and opacity. */
export function hexColor(hex: string): { color: { r: number; g: number; b: number }; opacity: number } {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { color: { r: n(0), g: n(2), b: n(4) }, opacity: h.length === 8 ? Math.round(n(6) * 1000) / 1000 : 1 };
}

async function variable(ctx: Ctx, key: string, path: string): Promise<Variable | null> {
  if (!ctx.vars.has(key)) {
    try { ctx.vars.set(key, await ctx.api.variables.importVariableByKeyAsync(key)); }
    catch (e) { ctx.vars.set(key, null); ctx.failed.push({ path, reason: `变量 ${key} 导入不了，用了写死的值（${message(e)}）` }); }
  }
  return ctx.vars.get(key) ?? null;
}

async function paint(ctx: Ctx, p: CanvasPaint, path: string): Promise<SolidPaint | null> {
  const value = typeof p === "string" ? p : p.value;
  const base: SolidPaint = value ? { type: "SOLID", ...hexColor(value) } : { type: "SOLID", color: { r: 0.5, g: 0.5, b: 0.5 } };
  if (typeof p === "string") return base;
  const v = await variable(ctx, p.var, path);
  if (!v) return value ? base : null;
  return ctx.api.variables.setBoundVariableForPaint(base, "color", v);
}

/** A number: written out, or bound to a variable on `fields` of the node (the value is set first, as a fallback). */
async function num(ctx: Ctx, node: SceneNode, n: CanvasNumber | undefined, fields: string[], set: (v: number) => void, path: string) {
  if (n === undefined) return;
  if (typeof n === "number") return set(n);
  if (n.value !== undefined) set(n.value);
  const v = await variable(ctx, n.var, path);
  if (!v) return;
  for (const f of fields) {
    try { node.setBoundVariable?.(f, v); }
    catch (e) { ctx.failed.push({ path, reason: `${f} 绑不上变量 ${n.var}（${message(e)}）` }); }
  }
}

async function font(ctx: Ctx, want: FontName, path: string): Promise<FontName> {
  const id = `${want.family}/${want.style}`;
  if (!ctx.fonts.has(id)) {
    try { await ctx.api.loadFontAsync(want); ctx.fonts.set(id, want); }
    catch { ctx.fonts.set(id, null); }
  }
  const got = ctx.fonts.get(id);
  if (got) return got;
  ctx.notes.add(`字体 ${want.family} ${want.style} 装不上，用了 Inter Regular`);
  if (!ctx.fonts.has("Inter/Regular")) {
    try { await ctx.api.loadFontAsync(FALLBACK_FONT); ctx.fonts.set("Inter/Regular", FALLBACK_FONT); }
    catch (e) { throw new Error(`连 Inter Regular 都装不上：${message(e)}`); }
  }
  void path;
  return FALLBACK_FONT;
}

async function component(ctx: Ctx, key: string, set: boolean): Promise<ComponentNode | ComponentSetNode | null> {
  const id = `${set ? "set" : "one"}:${key}`;
  if (!ctx.comps.has(id)) {
    // A key may be a component set's or a single component's: try the one asked for, then the other.
    const tries = set ? [() => ctx.api.importComponentSetByKeyAsync(key), () => ctx.api.importComponentByKeyAsync(key)] : [() => ctx.api.importComponentByKeyAsync(key), () => ctx.api.importComponentSetByKeyAsync(key)];
    let got: ComponentNode | ComponentSetNode | null = null;
    for (const t of tries) {
      try { got = await t(); break; } catch { /* the other kind, or not there */ }
    }
    ctx.comps.set(id, got);
  }
  return ctx.comps.get(id) ?? null;
}

/** The properties of an instance by the names people write: `text` is its first text property; `Label` matches `Label#12:3`. */
export function instanceProps(have: Record<string, { type: string }>, want: Record<string, string | boolean>): { props: Record<string, string | boolean>; unknown: string[] } {
  const props: Record<string, string | boolean> = {};
  const unknown: string[] = [];
  const keys = Object.keys(have);
  for (const [k, v] of Object.entries(want)) {
    const hit = keys.find((x) => x === k || x.split("#")[0] === k) ?? (k === "text" ? keys.find((x) => have[x].type === "TEXT") : undefined);
    if (hit) props[hit] = v;
    else unknown.push(k);
  }
  return { props, unknown };
}

const ALIGN = { start: "MIN", center: "CENTER", end: "MAX", baseline: "BASELINE", "space-between": "SPACE_BETWEEN" } as const;

async function styleNode(ctx: Ctx, node: SceneNode, l: CanvasLayer, path: string) {
  if (l.name) node.name = l.name;
  const w = typeof l.width === "number" ? l.width : l.width?.value, h = typeof l.height === "number" ? l.height : l.height?.value;
  if ((w !== undefined || h !== undefined) && node.resize) node.resize(Math.max(0.01, w ?? node.width), Math.max(0.01, h ?? node.height));
  if (typeof l.width === "object") await num(ctx, node, l.width, ["width"], () => {}, path);
  if (typeof l.height === "object") await num(ctx, node, l.height, ["height"], () => {}, path);
  if (l.x !== undefined) node.x = l.x;
  if (l.y !== undefined) node.y = l.y;
  if (l.type !== "text" && l.type !== "instance" && l.type !== "svg") {
    if (l.fill) { const p = await paint(ctx, l.fill, path); node.fills = p ? [p] : []; }
    else if (l.type === "frame") node.fills = [];
  }
  if (l.stroke) {
    const p = await paint(ctx, l.stroke.color, path);
    if (p) { node.strokes = [p]; node.strokeWeight = l.stroke.weight ?? 1; }
  }
  await num(ctx, node, l.radius, ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"], (v) => { node.cornerRadius = v; }, path);
  if (l.opacity !== undefined) node.opacity = l.opacity;
  if (l.shadow?.length) node.effects = l.shadow.map((s) => {
    const c = hexColor(s.color);
    return { type: s.inset ? "INNER_SHADOW" : "DROP_SHADOW", color: { ...c.color, a: c.opacity }, offset: { x: s.x, y: s.y }, radius: s.blur, spread: s.spread ?? 0, visible: true, blendMode: "NORMAL" };
  });
  if (l.clip !== undefined && l.type === "frame") node.clipsContent = l.clip;
  if (l.layout && l.type === "frame") {
    const a = l.layout;
    node.layoutMode = a.dir === "row" ? "HORIZONTAL" : "VERTICAL";
    // Keep the size it was given; children decide only when the layer asks to hug.
    node.primaryAxisSizingMode = "FIXED";
    node.counterAxisSizingMode = "FIXED";
    if (a.wrap) node.layoutWrap = "WRAP";
    await num(ctx, node, a.gap, ["itemSpacing"], (v) => { node.itemSpacing = v; }, path);
    if (a.pad) {
      const sides = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;
      for (let i = 0; i < 4; i++) await num(ctx, node, a.pad[i], [sides[i]], (v) => { node[sides[i]] = v; }, path);
    }
    if (a.align) node.counterAxisAlignItems = a.align === "baseline" ? "BASELINE" : ALIGN[a.align] as "MIN" | "CENTER" | "MAX";
    if (a.justify) node.primaryAxisAlignItems = ALIGN[a.justify] as "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  }
}

async function textNode(ctx: Ctx, l: CanvasLayer, path: string): Promise<SceneNode> {
  const node = ctx.api.createText();
  const f = l.font ?? {};
  const want: FontName = { family: f.family ?? "Inter", style: f.style ?? WEIGHT_STYLE[f.weight ?? 400] ?? "Regular" };
  node.fontName = await font(ctx, want, path);
  await num(ctx, node, f.size, ["fontSize"], (v) => { node.fontSize = v; }, path);
  if (f.lineHeight) node.lineHeight = { value: f.lineHeight, unit: "PIXELS" };
  node.characters = l.text ?? "";
  if (l.textAlign) node.textAlignHorizontal = l.textAlign === "left" ? "LEFT" : l.textAlign === "center" ? "CENTER" : "RIGHT";
  if (l.color) { const p = await paint(ctx, l.color, path); if (p) node.fills = [p]; }
  if (l.name) node.name = l.name;
  if (l.width !== undefined) {
    node.textAutoResize = "HEIGHT";
    const w = typeof l.width === "number" ? l.width : l.width.value;
    if (w && node.resize) node.resize(Math.max(1, w), node.height || 1);
  }
  if (l.x !== undefined) node.x = l.x;
  if (l.y !== undefined) node.y = l.y;
  if (l.opacity !== undefined) node.opacity = l.opacity;
  return node;
}

async function instanceNode(ctx: Ctx, l: CanvasLayer, path: string): Promise<SceneNode | null> {
  const c = l.component!;
  const got = await component(ctx, c.key, !!c.set || !!c.variant);
  if (!got) { ctx.failed.push({ path, reason: `组件 key ${c.key}${c.name ? `（${c.name}）` : ""} 不存在或没有权限导入` }); return null; }
  const main = got.type === "COMPONENT_SET" ? (got as ComponentSetNode).defaultVariant : (got as ComponentNode);
  const node = main.createInstance();
  const want = { ...(c.variant ?? {}), ...(c.props ?? {}) };
  if (Object.keys(want).length && node.setProperties) {
    const { props, unknown } = instanceProps(node.componentProperties ?? {}, want);
    try { if (Object.keys(props).length) node.setProperties(props); }
    catch (e) { ctx.failed.push({ path, reason: `组件属性设不上（${message(e)}）` }); }
    if (unknown.length) ctx.failed.push({ path, reason: `组件没有这些属性：${unknown.join("、")}` });
  }
  if (l.name) node.name = l.name;
  if (l.x !== undefined) node.x = l.x;
  if (l.y !== undefined) node.y = l.y;
  return node;
}

/** One layer and its children; null when it could not be made (the reason is in ctx.failed). */
async function make(ctx: Ctx, l: CanvasLayer, path: string): Promise<SceneNode | null> {
  try {
    if (l.type === "text") return await textNode(ctx, l, path);
    if (l.type === "instance") return await instanceNode(ctx, l, path);
    let node: SceneNode;
    if (l.type === "svg") {
      try { node = ctx.api.createNodeFromSvg(l.svg ?? ""); }
      catch (e) { ctx.failed.push({ path, reason: `SVG 读不了（${message(e)}）` }); return null; }
    } else node = l.type === "frame" ? ctx.api.createFrame() : l.type === "ellipse" ? ctx.api.createEllipse() : ctx.api.createRectangle();
    await styleNode(ctx, node, l, path);
    for (const [i, c] of (l.children ?? []).entries()) {
      const child = await make(ctx, c, `${path}/${c.name ?? `${c.type}${i + 1}`}`);
      if (!child) continue;
      node.appendChild?.(child);
      // Sizing in an auto layout is set once the child is in it (FILL needs an auto-layout parent).
      if (node.layoutMode && node.layoutMode !== "NONE" && c.sizing) {
        try {
          if (c.sizing.h) child.layoutSizingHorizontal = c.sizing.h.toUpperCase() as "FIXED" | "HUG" | "FILL";
          if (c.sizing.v) child.layoutSizingVertical = c.sizing.v.toUpperCase() as "FIXED" | "HUG" | "FILL";
        } catch (e) { ctx.failed.push({ path: `${path}/${c.name ?? c.type}`, reason: `尺寸方式设不上（${message(e)}）` }); }
      }
    }
    return node;
  } catch (e) {
    ctx.failed.push({ path, reason: message(e) });
    return null;
  }
}

/** The page by name (made when missing), loaded and shown. */
async function pageNamed(api: PluginAPI, name: string): Promise<PageNode> {
  let page = api.root.children.find((p) => p.name === name);
  if (!page) { page = api.createPage(); page.name = name; }
  await page.loadAsync();
  if (api.currentPage !== page) await api.setCurrentPageAsync(page);
  return page;
}

const pageOf = (n: BaseNode | null): string => {
  let at: BaseNode | null = n;
  while (at && at.type !== "PAGE") at = at.parent;
  return at?.name ?? "?";
};

/** What a change would do to a layer, in words for the designer. */
export function describeChange(c: CanvasChange): string[] {
  const s = c.set;
  const v = (x: unknown) => (typeof x === "object" && x ? `变量 ${(x as { var: string }).var}` : String(x));
  const out: string[] = [];
  if (s.name !== undefined) out.push(`改名为「${s.name}」`);
  if (s.text !== undefined) out.push(`文字改成「${s.text.slice(0, 60)}${s.text.length > 60 ? "…" : ""}」`);
  if (s.fill !== undefined) out.push(`填充改成 ${v(s.fill)}`);
  if (s.color !== undefined) out.push(`文字颜色改成 ${v(s.color)}`);
  if (s.radius !== undefined) out.push(`圆角改成 ${v(s.radius)}`);
  if (s.opacity !== undefined) out.push(`不透明度改成 ${s.opacity}`);
  if (s.visible !== undefined) out.push(s.visible ? "显示" : "隐藏");
  if (s.x !== undefined || s.y !== undefined) out.push(`移到 ${s.x ?? "原 x"}, ${s.y ?? "原 y"}`);
  if (s.width !== undefined || s.height !== undefined) out.push(`尺寸改成 ${s.width ?? "原宽"} × ${s.height ?? "原高"}`);
  if (s.gap !== undefined) out.push(`间距改成 ${v(s.gap)}`);
  if (s.pad !== undefined) out.push(`内边距改成 ${s.pad.map(v).join(" ")}`);
  return out;
}

async function applyChange(ctx: Ctx, node: SceneNode, c: CanvasChange) {
  const s = c.set, path = `${node.name}（${node.id}）`;
  if (s.name !== undefined) node.name = s.name;
  if (s.text !== undefined) {
    if (node.type !== "TEXT") ctx.failed.push({ path, reason: "不是文字图层，没改文字" });
    else {
      const f = node.fontName;
      if (f && typeof f === "object") await font(ctx, f, path);
      node.characters = s.text;
    }
  }
  if (s.fill !== undefined) { const p = await paint(ctx, s.fill, path); if (p) node.fills = [p]; }
  if (s.color !== undefined) { const p = await paint(ctx, s.color, path); if (p) node.fills = [p]; }
  await num(ctx, node, s.radius, ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"], (v) => { node.cornerRadius = v; }, path);
  if (s.opacity !== undefined) node.opacity = s.opacity;
  if (s.visible !== undefined) node.visible = s.visible;
  if (s.x !== undefined) node.x = s.x;
  if (s.y !== undefined) node.y = s.y;
  if ((s.width !== undefined || s.height !== undefined) && node.resize) node.resize(s.width ?? node.width, s.height ?? node.height);
  await num(ctx, node, s.gap, ["itemSpacing"], (v) => { node.itemSpacing = v; }, path);
  if (s.pad) {
    const sides = ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;
    for (let i = 0; i < 4; i++) await num(ctx, node, s.pad[i], [sides[i]], (v) => { node[sides[i]] = v; }, path);
  }
}

/** The nodes as Figma's REST-shaped JSON, and the names of the variables bound in them. */
export async function exportNodes(api: PluginAPI, nodes: ReadonlyArray<SceneNode>) {
  const out: { id: string; json: Record<string, unknown> }[] = [];
  const ids = new Set<string>();
  const visit = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(visit);
    const o = v as Record<string, unknown>;
    if (o.type === "VARIABLE_ALIAS" && typeof o.id === "string") ids.add(o.id);
    for (const x of Object.values(o)) visit(x);
  };
  for (const n of nodes) {
    const json = (await n.exportAsync({ format: "JSON_REST_V1" })) as Record<string, unknown>;
    out.push({ id: n.id, json });
    visit(json.document ?? json);
  }
  const variables: Record<string, string> = {};
  for (const id of [...ids].slice(0, 500)) {
    try { const v = await api.variables.getVariableByIdAsync(id); if (v) variables[id] = v.name; } catch { /* a library variable not in this file */ }
  }
  return { nodes: out, variables };
}

const fileInfo = (api: PluginAPI) => ({ fileKey: api.fileKey ?? null, fileName: api.root.name, page: { id: api.currentPage.id, name: api.currentPage.name } });

async function draw(api: PluginAPI, d: CanvasDraw & { readDepth?: number }, confirm: Confirm): Promise<TaskResult> {
  const ctx: Ctx = { api, failed: [], notes: new Set(), fonts: new Map(), vars: new Map(), comps: new Map() };
  const changes = d.changes ?? [];
  // Existing layers first: list them, and wait for the designer.
  const targets: { node: SceneNode; change: CanvasChange }[] = [];
  let confirmed = false;
  if (changes.length) {
    const items: ChangeItem[] = [];
    for (const c of changes) {
      const node = (await api.getNodeByIdAsync(c.node)) as SceneNode | null;
      if (!node || node.removed) { items.push({ node: c.node, name: "（找不到）", page: "?", what: describeChange(c), why: c.why, missing: true }); continue; }
      targets.push({ node, change: c });
      items.push({ node: c.node, name: node.name, page: pageOf(node), what: describeChange(c), why: c.why });
    }
    const answer = await confirm(items);
    if (answer !== "yes") return { ok: true, result: { ...fileInfo(api), executed: false, confirmed: false, declined: answer === "no", created: [], changed: [] } };
    confirmed = true;
  }
  api.commitUndo();
  const created: SceneNode[] = [];
  const changed: { id: string; name: string }[] = [];
  for (const { node, change } of targets) {
    try { await applyChange(ctx, node, change); changed.push({ id: node.id, name: node.name }); }
    catch (e) { ctx.failed.push({ path: `${node.name}（${node.id}）`, reason: message(e) }); }
  }
  let page: PageNode | null = null;
  if (d.layers.length) {
    let parent: { appendChild(c: SceneNode): void } | null = null;
    if (d.parent) {
      const p = (await api.getNodeByIdAsync(d.parent)) as SceneNode | null;
      if (!p?.appendChild) return { ok: false, error: `找不到可以放图层的 frame ${d.parent}` };
      parent = p as unknown as { appendChild(c: SceneNode): void };
    } else {
      page = await pageNamed(api, d.page ?? DRAFT_PAGE);
      parent = page;
    }
    // Next to what is already there, unless told where.
    let x = d.at?.[0] ?? 0, y = d.at?.[1] ?? 0;
    if (!d.at && page) {
      const right = page.children.reduce((m, n) => Math.max(m, n.x + n.width), -Infinity);
      if (Number.isFinite(right)) x = right + 120;
    }
    for (const [i, l] of d.layers.entries()) {
      const node = await make(ctx, l, l.name ?? `${l.type}${i + 1}`);
      if (!node) continue;
      parent.appendChild(node);
      if (!d.parent) {
        if (l.x === undefined) node.x = x;
        if (l.y === undefined) node.y = y;
        x = node.x + node.width + 80;
      }
      created.push(node);
    }
    if (created.length) api.viewport.scrollAndZoomIntoView(created);
  }
  api.commitUndo();
  const readback = created.length ? await exportNodes(api, created.slice(0, 10)) : { nodes: [], variables: {} };
  for (const note of ctx.notes) ctx.failed.push({ path: "字体", reason: note });
  return {
    ok: true,
    result: {
      ...fileInfo(api), executed: true, confirmed, created: created.map((n) => ({ id: n.id, name: n.name })), changed,
      failed: ctx.failed.slice(0, 200), readback: readback.nodes, variables: readback.variables,
    },
  };
}

async function selection(api: PluginAPI, args: { render?: boolean; max?: number }): Promise<TaskResult> {
  const nodes = api.currentPage.selection.slice(0, args.max ?? 10);
  const { nodes: exported, variables } = await exportNodes(api, nodes);
  const images: { id: string; png: string }[] = [];
  if (args.render) for (const n of nodes.slice(0, 3)) {
    try { images.push({ id: n.id, png: api.base64Encode((await n.exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 1 } })) as Uint8Array) }); }
    catch { /* a node that does not export */ }
  }
  return { ok: true, result: { ...fileInfo(api), nodes: exported, variables, images, more: Math.max(0, api.currentPage.selection.length - nodes.length) } };
}

const LEVEL_COLOR: Record<string, string> = { error: "#d9363e", warn: "#d48806", design: "#2f5bd3" };

/** Remove what omem marked on the current page: the label group and annotations it wrote. */
export function clearMarks(api: PluginAPI): number {
  let count = 0;
  const page = api.currentPage;
  for (const n of [...page.children]) if (n.name === LABEL_GROUP) { count += n.children?.length ?? 1; n.remove(); }
  const marked = page.findAll?.((n) => !!n.annotations?.some((a) => (a.labelMarkdown ?? a.label ?? "").includes(ANNOTATION_MARK))) ?? [];
  for (const n of marked) {
    try { n.annotations = n.annotations!.filter((a) => !(a.labelMarkdown ?? a.label ?? "").includes(ANNOTATION_MARK)); count++; } catch { /* read-only here */ }
  }
  return count;
}

async function annotate(api: PluginAPI, args: { items?: { node: string; text: string; level?: string }[]; clear?: boolean; mode?: string }): Promise<TaskResult> {
  api.commitUndo();
  const cleared = args.clear ? clearMarks(api) : 0;
  let annotated = 0, labeled = 0;
  const missing: string[] = [];
  let group: SceneNode | null = null;
  const items = args.items ?? [];
  const ctx: Ctx = { api, failed: [], notes: new Set(), fonts: new Map(), vars: new Map(), comps: new Map() };
  for (const [i, it] of items.entries()) {
    const node = (await api.getNodeByIdAsync(it.node)) as SceneNode | null;
    if (!node || node.removed) { missing.push(it.node); continue; }
    const text = `${ANNOTATION_MARK} ${i + 1}. ${it.text}`;
    if (args.mode !== "labels" && node.annotations !== undefined) {
      try {
        node.annotations = [...node.annotations.filter((a) => !(a.labelMarkdown ?? a.label ?? "").includes(ANNOTATION_MARK)), { labelMarkdown: text }];
        annotated++;
        continue;
      } catch { /* this node takes no annotations: a label instead */ }
    }
    if (!group) {
      group = api.createFrame();
      group.name = LABEL_GROUP;
      group.fills = [];
      group.clipsContent = false;
      group.resize?.(1, 1);
      api.currentPage.appendChild(group);
      group.x = 0;
      group.y = 0;
    }
    const where = absolute(node);
    const label = await make(ctx, {
      type: "frame", name: `${i + 1}. ${it.text.slice(0, 40)}`, fill: LEVEL_COLOR[it.level ?? "warn"] ?? LEVEL_COLOR.warn, radius: 4,
      layout: { dir: "row", pad: [2, 6, 2, 6] }, width: 24, height: 18,
      children: [{ type: "text", text: `${i + 1} ${it.text.slice(0, 60)}`, font: { size: 11 }, color: "#ffffff" }],
    }, `标注 ${i + 1}`);
    if (!label) continue;
    label.primaryAxisSizingMode = "AUTO";
    label.counterAxisSizingMode = "AUTO";
    group.appendChild?.(label);
    label.x = where.x + where.width + 4;
    label.y = where.y;
    labeled++;
  }
  api.commitUndo();
  return { ok: true, result: { ...fileInfo(api), annotated, labeled, cleared, missing, failed: ctx.failed.slice(0, 50) } };
}

/** A node's position on its page: x/y are relative to the parent, so add up the parents that are not the page. */
function absolute(node: SceneNode): { x: number; y: number; width: number; height: number } {
  let x = node.x, y = node.y;
  let p = node.parent as SceneNode | null;
  while (p && p.type !== "PAGE" && p.type !== "DOCUMENT") { x += p.x ?? 0; y += p.y ?? 0; p = p.parent as SceneNode | null; }
  return { x, y, width: node.width, height: node.height };
}

/** Run one task from omem. Never throws: a failure is a result with `ok: false`. */
export async function runTask(api: PluginAPI, task: Task, confirm: Confirm): Promise<TaskResult> {
  try {
    if (task.kind === "selection") return await selection(api, task.args as { render?: boolean; max?: number });
    if (task.kind === "draw") return await draw(api, task.args as unknown as CanvasDraw, confirm);
    if (task.kind === "annotate") return await annotate(api, task.args as { items?: { node: string; text: string }[] });
    if (task.kind === "read") {
      const ids = (task.args.nodes as string[] | undefined) ?? [];
      const nodes = (await Promise.all(ids.slice(0, 10).map((id) => api.getNodeByIdAsync(id)))).filter((n): n is SceneNode => !!n);
      return { ok: true, result: { ...fileInfo(api), ...(await exportNodes(api, nodes)) } };
    }
    return { ok: false, error: `插件不认识任务 ${task.kind}：请更新插件` };
  } catch (e) {
    return { ok: false, error: message(e) };
  }
}


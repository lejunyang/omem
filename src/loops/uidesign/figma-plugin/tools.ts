/**
 * The assistant's tools on the caller's own Figma canvas (docs/v2/loops/ui-design.md §9.3, group
 * `figma-canvas`): they go through the Figma plugin the caller paired and has open (channel.ts), so
 * they live in the host and not in the Figma platform pack: only the host knows whose plugin is open.
 * Nobody reaches another person's canvas: a call always goes to the plugins of `ctx.userId`.
 *
 * Drawing and annotating are writes: each one is written to audit_events and the run. Changing
 * existing layers waits for the designer to confirm in the plugin; drawing new ones does not.
 */
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { HttpError } from "../../../core/util.ts";
import { figmaToProbe, type FigmaLibrary, type FigmaNode } from "../../../../plugins/figma/probe.ts";
import { countLayers, DRAFT_PAGE, MAX_LAYERS, type CanvasDraw } from "../canvas-layers.ts";
import type { annotateArgs, drawArgs, fromProtoArgs, selectionArgs } from "./args.ts";
export { annotateArgs, drawArgs, fromProtoArgs, selectionArgs, statusArgs } from "./args.ts";
import type { Probe, ProbeNode } from "../types.ts";
import { figmaPluginChannel, offlineText, type CanvasResult } from "./channel.ts";

const SECONDS = { read: 60, draw: 120, confirm: 300 };
const NODE_ID = /^I?\d+:\d+(;I?\d+:\d+)*$/;
const who = (ctx: ToolContext) => ctx.userId;

/** The one line a write leaves in audit_events and the run. */
async function recordWrite(ctx: ToolContext, tool: string, result: Record<string, unknown>, detail: Record<string, unknown>, text: string) {
  await audit(ctx.app, who(ctx), `figma.canvas.${tool}`, String(result.fileKey ?? result.fileName ?? "figma"), {
    runId: ctx.runId, fileKey: result.fileKey ?? null, fileName: result.fileName ?? null, page: (result.page as { name?: string } | undefined)?.name ?? null, ...detail,
  });
  if (ctx.runId) await addRunEvent(ctx.app, ctx.runId, "status", { text, write: { plugin: "figma-canvas", tool: `figma_canvas_${tool}`, ok: true } });
}

function failed(r: CanvasResult, what: string): never {
  throw new HttpError(409, r.error?.includes("插件") ? r.error : `${what}没有成功：${r.error ?? "插件没有说原因"}`);
}

type Exported = { id: string; json?: Record<string, unknown> };
/** The plugin's exports (REST-shaped JSON of nodes) as one snapshot; several nodes sit under one root. */
export function exportsToProbe(nodes: Exported[], meta: { fileKey?: string | null; fileName?: string; page?: { id: string; name: string }; variables?: Record<string, string>; depth?: number }): Probe | null {
  const trees: ProbeNode[] = [];
  for (const n of nodes) {
    const json = (n.json ?? {}) as { document?: FigmaNode } & FigmaLibrary;
    const doc = (json.document ?? json) as FigmaNode;
    if (!doc?.id || !doc.type) continue;
    trees.push(figmaToProbe(doc, { depth: meta.depth ?? 6, library: { components: json.components, componentSets: json.componentSets }, variables: meta.variables }));
  }
  if (!trees.length) return null;
  const root: ProbeNode = trees.length === 1 ? trees[0] : (() => {
    // Several nodes: a root around them, each placed by where it is on the page.
    const boxes = trees.map((t) => t.box);
    const x0 = Math.min(...boxes.map((b) => b[0])), y0 = Math.min(...boxes.map((b) => b[1]));
    const x1 = Math.max(...boxes.map((b) => b[0] + b[2])), y1 = Math.max(...boxes.map((b) => b[1] + b[3]));
    return { id: "selection", sel: "selection", tag: "selection", name: "选中的图层", box: [0, 0, x1 - x0, y1 - y0], style: {}, children: trees };
  })();
  const key = meta.fileKey;
  const url = key ? `https://www.figma.com/design/${key}?node-id=${encodeURIComponent(trees[0].id.replace(/:/g, "-"))}` : `figma://${encodeURIComponent(meta.fileName ?? "file")}/${trees[0].id}`;
  return { source: "figma", url, viewport: [Math.max(1, Math.round(root.box[2])), Math.max(1, Math.round(root.box[3]))], dpr: 1, at: new Date().toISOString(), root, ...(key ? {} : { note: "插件拿不到文件 key（不是组织内发布的插件），地址只用来认出是哪个文件" }) };
}

const nodeLink = (fileKey: unknown, id: string) => typeof fileKey === "string" && fileKey ? `https://www.figma.com/design/${fileKey}?node-id=${encodeURIComponent(id.replace(/:/g, "-"))}` : id;

async function keepProbe(ctx: ToolContext, probe: Probe, spaceId: string) {
  const { saveProbe } = await import("../probe/store.ts");
  return saveProbe(ctx.app, ctx.runId, probe, spaceId);
}

export async function canvasStatus(ctx: ToolContext): Promise<string> {
  const open = figmaPluginChannel(ctx.app).open(who(ctx));
  if (!open.length) return offlineText(ctx.app, who(ctx));
  return open.map((c, i) => {
    const sel = c.selection ? (c.selection.count ? `选中 ${c.selection.count} 个：${c.selection.names.join("、")}${c.selection.count > c.selection.names.length ? "…" : ""}` : "没有选中") : "选中情况不明";
    const state = c.confirming ? "，正在等设计同学确认改动" : c.busy.length ? `，在做：${c.busy.join("、")}` : "";
    return `${i === 0 ? "（最近在用）" : ""}文件「${c.fileName}」${c.fileKey ? `（key ${c.fileKey}）` : ""}，页面「${c.page.name}」，${sel}${state}；插件版本 ${c.version}`;
  }).join("\n");
}

export async function canvasSelection(ctx: ToolContext, a: z.infer<typeof selectionArgs>, spaceId: string): Promise<string> {
  const depth = a.depth ?? 6;
  const r = await figmaPluginChannel(ctx.app).send({ userId: who(ctx), runId: ctx.runId, kind: "selection", args: { render: !!a.render, depth, max: 10 }, title: "读选中的图层", file: a.file, timeoutMs: SECONDS.read * 1000 });
  if (!r.ok) failed(r, "读选中");
  const res = r.result ?? {};
  const nodes = (res.nodes as Exported[] | undefined) ?? [];
  if (!nodes.length) return `Figma 里「${res.fileName ?? "文件"}」的页面「${(res.page as { name?: string })?.name ?? "?"}」现在没有选中任何图层：请设计同学先选中要看的图层。`;
  const probe = exportsToProbe(nodes, { fileKey: res.fileKey as string | null, fileName: res.fileName as string, page: res.page as { id: string; name: string }, variables: res.variables as Record<string, string>, depth });
  if (!probe) return "插件交回的选中内容读不出节点树（插件版本太旧？）：请更新插件后再试。";
  const handle = await keepProbe(ctx, probe, spaceId);
  const shots: string[] = [];
  const images = (res.images as { id: string; png: string }[] | undefined) ?? [];
  for (const img of images.slice(0, 3)) {
    if (!ctx.runId || !/^[\w+/]+={0,2}$/.test(img.png)) continue;
    const { attachBytes } = await import("../../../kernel/agent/run/artifacts.ts");
    const art = await attachBytes(ctx.app, ctx.runId, Buffer.from(img.png, "base64"), `figma-${img.id.replace(/[^\w-]/g, "-")}.png`, { source: "check", by: "host", caption: `Figma 选中的图层 ${img.id}` });
    shots.push(art.url);
  }
  let count = 0;
  const comps = new Set<string>();
  const walk = (n: ProbeNode) => { count++; if (n.comp) comps.add(n.comp.name); n.children.forEach(walk); };
  walk(probe.root);
  return [
    `选中 ${nodes.length} 个图层（文件「${res.fileName}」，页面「${(res.page as { name?: string })?.name}」）：${nodes.map((n) => nodeLink(res.fileKey, n.id)).join("、")}`,
    `节点树 ${count} 个节点${comps.size ? `，组件：${[...comps].slice(0, 12).join("、")}` : ""}，存成页面快照 ${handle}。`,
    shots.length ? `渲染图：${shots.join("、")}` : a.render ? (ctx.runId ? "渲染图没导出来。" : "渲染图不在运行里，没有存。") : "",
    `用 uidesign_check(probe="${handle}") 按规范检查；要和页面对照时把它当 baseline。`,
  ].filter(Boolean).join("\n");
}

/** Draw (and change) on the caller's canvas; returns the text and the readback snapshot's handle. */
export async function canvasDraw(ctx: ToolContext, a: z.infer<typeof drawArgs>, spaceId: string, label = "画图"): Promise<string> {
  if (ctx.shadow) throw new HttpError(403, "对比运行不往 Figma 里画");
  const layers = a.layers ?? [];
  const changes = a.changes ?? [];
  if (!layers.length && !changes.length) throw new HttpError(400, "给 layers（要画的新图层）或 changes（要改的已有图层）");
  const n = countLayers(layers);
  if (n > MAX_LAYERS) throw new HttpError(400, `一次最多画 ${MAX_LAYERS} 个图层，这次有 ${n} 个：分几次画`);
  const draw: CanvasDraw = { layers, ...(changes.length ? { changes } : {}), page: a.page?.trim() || DRAFT_PAGE, ...(a.parent ? { parent: a.parent } : {}), ...(a.at ? { at: a.at } : {}) };
  const r = await figmaPluginChannel(ctx.app).send({
    userId: who(ctx), runId: ctx.runId, kind: "draw", args: { ...draw, readDepth: 6 }, title: changes.length ? `${label}（改 ${changes.length} 个已有图层，要确认）` : label,
    file: a.file, timeoutMs: (changes.length ? SECONDS.confirm : SECONDS.draw) * 1000,
  });
  if (!r.ok) failed(r, label);
  const res = r.result ?? {};
  const created = (res.created as { id: string; name: string }[] | undefined) ?? [];
  const changed = (res.changed as { id: string; name: string }[] | undefined) ?? [];
  const fails = (res.failed as { path: string; reason: string }[] | undefined) ?? [];
  // Changing existing layers counts only when the designer confirmed it in the plugin.
  const declined = changes.length > 0 && res.confirmed !== true;
  if (declined && changed.length) throw new HttpError(502, "插件没有确认就报告改了已有图层：这次结果不认，请更新插件");
  if (declined && !created.length) {
    await recordWrite(ctx, "draw", res, { executed: false, changes: changes.length, reason: res.declined ? "declined" : "unconfirmed" }, `Figma：改 ${changes.length} 个已有图层没有执行（设计同学${res.declined ? "选了不执行" : "没有确认"}）`);
    return `没有执行：设计同学${res.declined ? "在插件里选了“不执行”" : "没有在插件里确认"}这 ${changes.length} 处改动，画布没有变。`;
  }
  const page = res.page as { id: string; name: string } | undefined;
  await recordWrite(ctx, "draw", res, { executed: true, created: created.length, changed: changed.length, failed: fails.length }, `Figma：在「${page?.name ?? "?"}」画了 ${created.length} 个图层${changed.length ? `、改了 ${changed.length} 个` : ""}${fails.length ? `，${fails.length} 个没画成` : ""}`);
  const readback = (res.readback as Exported[] | undefined) ?? [];
  const probe = readback.length ? exportsToProbe(readback, { fileKey: res.fileKey as string | null, fileName: res.fileName as string, page, variables: res.variables as Record<string, string> }) : null;
  const handle = probe ? await keepProbe(ctx, probe, spaceId) : null;
  return [
    `已在文件「${res.fileName}」的页面「${page?.name}」画了 ${created.length} 个顶层图层${declined ? "（改已有图层没有确认，没有改）" : changed.length ? `，改了 ${changed.length} 个已有图层（设计同学确认过）` : ""}；一次撤销（Ctrl/Cmd+Z）能整个退回。`,
    created.length ? `新图层：${created.slice(0, 10).map((c) => `${c.name} ${nodeLink(res.fileKey, c.id)}`).join("；")}` : "",
    fails.length ? `没画成的 ${fails.length} 处：${fails.slice(0, 10).map((f) => `${f.path}：${f.reason}`).join("；")}` : "",
    handle ? `读回的节点树存成页面快照 ${handle}：用 uidesign_check(probe="${handle}") 检查，有 error 就改了再画（最多三轮）。` : "",
  ].filter(Boolean).join("\n");
}

export async function canvasAnnotate(ctx: ToolContext, a: z.infer<typeof annotateArgs>): Promise<string> {
  if (ctx.shadow) throw new HttpError(403, "对比运行不往 Figma 里标注");
  const items: { node: string; text: string; level?: string }[] = [...(a.items ?? [])];
  let skipped = 0;
  if (a.check) {
    const { readCheck, checkFindings } = await import("../checks.ts");
    const { scopeFor } = await import("../../../core/users.ts");
    const c = await readCheck(ctx.app, await scopeFor(ctx.app, who(ctx), ctx.spaces), a.check);
    for (const f of await checkFindings(ctx.app, c.id, "open")) {
      if (!f.node || !NODE_ID.test(f.node)) { skipped++; continue; }
      const what = [f.rule, f.actual && `现在 ${f.actual}`, f.expected && `应为 ${f.expected}`, f.fix && `建议 ${f.fix}`].filter(Boolean).join("，");
      items.push({ node: f.node, text: what, level: f.level });
    }
    if (!items.length && !a.clear) return `检查 ${c.id} 里没有能标到 Figma 节点上的问题${skipped ? `（${skipped} 条的节点不是 Figma 节点：检查的不是 Figma 稿）` : "（都已处理）"}。`;
  }
  if (!items.length && !a.clear) throw new HttpError(400, "给 check（检查 id）或 items（节点和要标的话），或 clear 清掉以前标的");
  const r = await figmaPluginChannel(ctx.app).send({ userId: who(ctx), runId: ctx.runId, kind: "annotate", args: { items: items.slice(0, 200), clear: !!a.clear, mode: a.labels ? "labels" : "auto" }, title: items.length ? `标 ${items.length} 个问题` : "清掉标注", file: a.file, timeoutMs: SECONDS.read * 1000 });
  if (!r.ok) failed(r, "标注");
  const res = r.result ?? {};
  const annotated = Number(res.annotated ?? 0), labeled = Number(res.labeled ?? 0), cleared = Number(res.cleared ?? 0);
  const missing = (res.missing as string[] | undefined) ?? [];
  await recordWrite(ctx, "annotate", res, { items: items.length, annotated, labeled, cleared, missing: missing.length }, `Figma：标了 ${annotated + labeled} 个问题${cleared ? `，清掉 ${cleared} 个旧标注` : ""}`);
  return [
    cleared ? `清掉了 omem 以前标的 ${cleared} 处。` : "",
    items.length ? `标了 ${annotated + labeled} 个问题${annotated ? `（${annotated} 个用 Figma 的标注` : "（"}${labeled ? `${annotated ? "，" : ""}${labeled} 个画成“omem 标注”分组里的编号标签` : ""}）。` : "",
    missing.length ? `${missing.length} 个节点在文件里找不到：${missing.slice(0, 10).join("、")}` : "",
    skipped ? `另有 ${skipped} 条问题的节点不是 Figma 节点，没有标。` : "",
    labeled ? "标签能在插件里一键清掉，或再调一次 figma_canvas_annotate(clear=true)。" : "",
  ].filter(Boolean).join("\n");
}

export async function canvasFromProto(ctx: ToolContext, a: z.infer<typeof fromProtoArgs>, spaceId: string): Promise<string> {
  const { resolveBaseline, findNode } = await import("../compare-check.ts");
  const { scopeFor } = await import("../../../core/users.ts");
  const scope = await scopeFor(ctx.app, who(ctx), ctx.spaces);
  const ref = a.proto.trim();
  const base = await resolveBaseline(ctx.app, { userId: who(ctx), runId: ctx.runId, spaceId, canRead: (s) => !scope || scope.includes(s) }, /^prb/.test(ref) ? ref : ref.startsWith("proto:") ? ref : `proto:${ref}`);
  if (base.key.startsWith("figma:")) throw new HttpError(400, "给原型的场景（proto:…）或页面快照（prb…），不是 Figma 节点");
  let probe = base.probe;
  if (a.node) {
    const n = findNode(probe.root, a.node);
    if (!n) throw new HttpError(404, `快照里没有节点 ${a.node}`);
    probe = { ...probe, root: n };
  }
  // The spec of the space, by the page's address and width (uidesign.specs).
  const { loadSpecNamed, specNameFor, SpecError } = await import("../spec.ts");
  const { pageWhere } = await import("../spec-scope.ts");
  let spec = null;
  const notes: string[] = [];
  try {
    const name = (await specNameFor(ctx.app, spaceId, pageWhere(probe.url, probe.viewport?.[0])))?.name;
    spec = name ? loadSpecNamed(ctx.app, name) : null;
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    notes.push(`设计规范读不了，按样式画、不换组件：${e.message}`);
  }
  const { probeToLayers } = await import("../probe/to-layers.ts");
  const out = probeToLayers(probe, spec, { name: base.label.slice(0, 120) });
  const s = out.stats;
  const drawn = await canvasDraw(ctx, { layers: [out.root], page: a.page, at: a.at, file: a.file }, spaceId, `按${base.label}生成图层`);
  return [
    `按${base.label}生成：${s.nodes} 个节点，${s.instances} 个换成组件库实例，${s.custom} 个自有块按样式画，${s.bound} 处颜色或尺寸绑了变量、${s.written} 处写死。`,
    ...notes, ...out.notes, drawn,
  ].join("\n");
}


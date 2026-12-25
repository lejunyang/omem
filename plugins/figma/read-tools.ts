import type { PluginApi, PluginConnection, PluginContext } from "../../src/kernel/modules/plugins/types.ts";
import type { Probe } from "../../packages/plugin-sdk/probe.ts";
import { figma, figmaJson, fileKey, nodeIds, nodeLink, refused } from "./api.ts";
import { componentCatalog, type FigmaComponentMeta, type FigmaComponentSetMeta } from "./components.ts";
import { boundVariableIds, figmaToProbe, fitProbes, type FigmaLibrary, type FigmaNode, type VariableNames } from "./probe.ts";
import { stylesToTokens, variablesToTokens, type FigmaStyle, type FigmaVariablesMeta } from "./tokens.ts";
import { needFeature } from "./write-tools.ts";

const DESIGN = { id: "design", label: "读设计稿" };

/**
 * Reading a design for the interface-design work (docs/v2/loops/ui-design.md §9.1, group `figma`): nodes as
 * the same tree a page is read into, frames rendered to images kept on the run, variables and styles
 * as a spec's tokens, and the published components with their variants. As the caller, with their
 * Figma connection.
 */
type NodesAnswer = { name: string; lastModified: string; nodes: Record<string, (FigmaLibrary & { document: FigmaNode }) | null> };

export const DEPTH = { default: 4, max: 8 };
export const MAX_CHARS = { default: 40_000, min: 2_000, max: 200_000 };
export const MAX_NODES = 10;
export const MAX_RENDER = 6;

async function variableNames(c: PluginConnection, key: string): Promise<VariableNames | null> {
  if (!c.features?.includes("variables")) return null;
  try {
    const r = await figmaJson<{ meta: FigmaVariablesMeta }>(c, `/v1/files/${encodeURIComponent(key)}/variables/local`);
    return Object.fromEntries(Object.values(r.meta?.variables ?? {}).map((v) => [v.id, v.name]));
  } catch {
    return null;
  }
}

/** /v1/files/:key/nodes, in batches the URL can carry. */
async function readNodes(c: PluginConnection, key: string, ids: string[], depth?: number): Promise<NodesAnswer> {
  const out: NodesAnswer = { name: "", lastModified: "", nodes: {} };
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const r = await figmaJson<NodesAnswer>(c, `/v1/files/${encodeURIComponent(key)}/nodes?ids=${encodeURIComponent(part.join(","))}${depth !== undefined ? `&depth=${depth}` : ""}`);
    out.name ||= r.name;
    out.lastModified ||= r.lastModified;
    Object.assign(out.nodes, r.nodes);
  }
  return out;
}

export function registerReadTools(api: PluginApi) {
  const z = api.z;
  const fileArg = z.string().min(1).describe("文件 key 或文件链接（figma.com/design/<key>/…）；链接带 node-id 时就是要读的节点");
  const nodesArg = z.union([z.string(), z.array(z.string())]).optional().describe("节点 id（1:2）或带 node-id 的链接，可以几个；file 是带 node-id 的链接时可以不写");

  api.tool({
    name: "figma_node",
    group: "figma",
    whenConnected: true,
    description:
      "读 Figma 里一个或几个节点（画框、组件、图层），整理成和网页检查同一种的节点树（ProbeNode）：box 是相对父节点内容区的 x、y、宽、高；自动布局写成 dir / gap / pad / align / justify；" +
      "填充是 bg（文字是 color），文字样式 fontSize / fontWeight / lineHeight，圆角 radius、描边 border、阴影 shadow、透明度 opacity；组件实例带 comp（组件名和变体值）；绑定了变量的属性在 vars 里写变量名。" +
      `depth 限层数（默认 ${DEPTH.default}，最多 ${DEPTH.max}），结果超过 max_chars 时从最深的一层往上截，被截掉的节点写 more（下面还有几个）。要看图用 figma_render。` +
      "save=true 时把每个节点（按 depth 读到的整棵，不受 max_chars 截断）存成页面快照，返回句柄：uidesign_check(probe=页面的快照, baseline=这个句柄) 拿它作对照的基准。",
    schema: z.object({
      file: fileArg,
      nodes: nodesArg,
      depth: z.number().int().min(0).max(DEPTH.max).optional().describe(`往下读几层，默认 ${DEPTH.default}`),
      max_chars: z.number().int().min(MAX_CHARS.min).max(MAX_CHARS.max).optional().describe(`结果最多多少字符，默认 ${MAX_CHARS.default}`),
      save: z.boolean().optional().describe("true：每个节点存成页面快照，返回句柄（对照检查的基准）"),
    }),
    async handler(ctx, a) {
      const c = await figma(ctx);
      await needFeature(ctx, c, DESIGN, "读节点");
      const key = fileKey(a.file);
      const ids = nodeIds(a.file, a.nodes, MAX_NODES);
      const depth = a.depth ?? DEPTH.default;
      let r: NodesAnswer;
      try {
        r = await readNodes(c, key, ids, depth);
      } catch (e) {
        return refused(ctx, e, "读节点", "design", "读设计稿");
      }
      const notes: string[] = [];
      const missing = ids.filter((id) => !r.nodes[id]?.document);
      if (missing.length) notes.push(`没有这些节点（id 不对，或已经删了）：${missing.join("、")}`);
      const found = ids.filter((id) => r.nodes[id]?.document);
      const varIds = new Set<string>();
      for (const id of found) boundVariableIds(r.nodes[id]!.document, depth, varIds);
      let names: VariableNames = {};
      if (varIds.size) {
        const got = await variableNames(c, key);
        if (got) names = got;
        else notes.push("变量名没读到（变量接口只对企业版开放，或没打开“读变量”）：vars 里写的是变量 id");
      }
      const probes: Probe[] = found.map((id) => {
        const n = r.nodes[id]!;
        const root = figmaToProbe(n.document, { depth, library: { components: n.components, componentSets: n.componentSets }, variables: names });
        return { source: "figma", url: nodeLink(key, id), viewport: [root.box[2], root.box[3]], dpr: 1, at: r.lastModified, root };
      });
      const saved: string[] = [];
      if (a.save) {
        if (!ctx.saveProbe) notes.push("这里存不了页面快照（save 没生效）");
        else for (const [i, p] of probes.entries()) {
          try {
            saved.push(`${found[i]} → ${(await ctx.saveProbe(p)).id}`);
          } catch (e) {
            notes.push(`${found[i]} 没存成页面快照：${(e as Error).message}`);
          }
        }
        if (saved.length) notes.push(`已存成页面快照（作对照的基准：uidesign_check 的 baseline 给句柄）：${saved.join("，")}`);
      }
      const fit = fitProbes(probes, a.max_chars ?? MAX_CHARS.default);
      if (fit.depth < 0) notes.push(`节点本身已经超过 ${a.max_chars ?? MAX_CHARS.default} 字符：少给几个节点，或调大 max_chars`);
      else if (fit.cut) notes.push(`结果太长，只给到第 ${fit.depth} 层（被截的节点写了 more）；要更深的，对子节点单独读`);
      const head = `${r.name || key} · 改于 ${r.lastModified?.slice(0, 16).replace("T", " ") ?? "?"} · ${found.length} 个节点，深 ${fit.cut ? fit.depth : depth} 层${notes.length ? `\n${notes.map((n) => `- ${n}`).join("\n")}` : ""}`;
      return `${head}\n${JSON.stringify({ file: key, probes: fit.items })}`;
    },
  });

  api.tool({
    name: "figma_render",
    group: "figma",
    whenConnected: true,
    description: `把 Figma 节点渲染成图片并存下来（有运行时存成这次运行的产物，没有时存成你的文件），返回能打开的地址、产物 id 和本机路径（能读图的话直接看）。一次最多 ${MAX_RENDER} 个节点；format 默认 png，scale 0.5–4（默认 2）。`,
    schema: z.object({
      file: fileArg,
      nodes: nodesArg,
      format: z.enum(["png", "jpg", "svg"]).optional(),
      scale: z.number().min(0.5).max(4).optional(),
    }),
    async handler(ctx, a) {
      if (!ctx.saveArtifact) throw new Error("这里存不了图片");
      const c = await figma(ctx);
      await needFeature(ctx, c, DESIGN, "渲染节点");
      const key = fileKey(a.file);
      const ids = nodeIds(a.file, a.nodes, MAX_RENDER);
      const format = a.format ?? "png";
      const scale = a.scale ?? 2;
      let r: { err?: string | null; images?: Record<string, string | null> };
      try {
        r = await figmaJson(c, `/v1/images/${encodeURIComponent(key)}?ids=${encodeURIComponent(ids.join(","))}&format=${format}${format === "svg" ? "" : `&scale=${scale}`}`);
      } catch (e) {
        return refused(ctx, e, "渲染节点", "design", "读设计稿");
      }
      if (r.err) throw new Error(`Figma 渲染失败：${r.err}`);
      const lines: string[] = [];
      for (const id of ids) {
        const url = r.images?.[id];
        if (!url) {
          lines.push(`- ${id}：Figma 没有渲染出来（节点不存在或是空的）`);
          continue;
        }
        if (!/^https:\/\//.test(url)) {
          lines.push(`- ${id}：Figma 给的图片地址不是 https，没有下载`);
          continue;
        }
        const res = await api.fetch(url);
        if (!res.ok) {
          lines.push(`- ${id}：下载图片失败（HTTP ${res.status}）`);
          continue;
        }
        const data = new Uint8Array(await res.arrayBuffer());
        try {
          const saved = await ctx.saveArtifact({ name: `figma-${key.slice(0, 12)}-${id.replace(/[:;]/g, "-")}.${format}`, data, caption: `Figma ${id} 的渲染图（${format}${format === "svg" ? "" : ` @${scale}x`}）` });
          lines.push(`- ${id}：${saved.url}（${saved.kind === "artifact" ? "运行产物" : "文件"} ${saved.id}，${Math.max(1, Math.round(saved.size / 1024))} KB${saved.path ? `，本机路径 ${saved.path}` : ""}）`);
        } catch (e) {
          lines.push(`- ${id}：没有存下：${(e as Error).message}`);
        }
      }
      return `${key} 的渲染图：\n${lines.join("\n")}`;
    },
  });

  api.tool({
    name: "figma_tokens",
    group: "figma",
    whenConnected: true,
    description:
      "把 Figma 文件的变量（和样式）整理成设计规范 tokens.json 的结构：颜色按模式（浅色 / 深色），间距、圆角、字号字重取数值档位去重排序，别名变量解到最终值。collections 只要这些集合。" +
      "变量接口只对企业版开放：没开启“读变量”或接口回 403 时改读发布的样式（颜色、文字、阴影样式），结果里会说明。",
    schema: z.object({
      file: fileArg,
      collections: z.array(z.string()).optional().describe("只整理这些变量集合（名字，不分大小写）"),
    }),
    async handler(ctx, a) {
      const c = await figma(ctx);
      const key = fileKey(a.file);
      const variables = c.features?.includes("variables");
      let from = "variables";
      let result: ReturnType<typeof variablesToTokens> | undefined;
      if (variables) {
        try {
          const r = await figmaJson<{ meta: FigmaVariablesMeta }>(c, `/v1/files/${encodeURIComponent(key)}/variables/local`);
          result = variablesToTokens(r.meta, { collections: a.collections });
        } catch (e) {
          if ((e as { status?: number }).status !== 403) throw e;
        }
      }
      if (!result) {
        from = "styles";
        result = await fromStyles(ctx, c, key);
        result.notes.unshift(variables ? "变量接口回 403（不是企业版，或没打开“读变量”）：改读样式" : "没有开启“读变量”：改读样式");
      }
      const tokens = { ...result.tokens, source: { figma: { file: key, ...(a.collections?.length ? { collections: a.collections } : {}) }, syncedAt: new Date().toISOString() } };
      const count = Object.keys(tokens.color).length;
      return [
        `${key} 的 token（来自${from === "variables" ? "变量" : "样式"}）：颜色 ${count} 个，间距 ${tokens.space.length} 档，圆角 ${tokens.radius.length} 档，字号 ${tokens.font.size.length} 档${tokens.modes?.length ? `，模式 ${tokens.modes.join("、")}` : ""}`,
        ...result.notes.map((n) => `- ${n}`),
        JSON.stringify(tokens),
      ].join("\n");
    },
  });

  api.tool({
    name: "figma_components",
    group: "figma",
    whenConnected: true,
    description: "列出 Figma 文件（或团队库）发布的组件和组件集：组件集带变体属性和各自的取值（Type: Primary / Secondary…），每项给 key 和名字，照着写设计规范 components.yaml 的 figma 一栏。team 给团队 id 时读团队库（地址里 /team/<id>）。",
    schema: z.object({
      file: z.string().optional().describe("文件 key 或链接；和 team 二选一"),
      team: z.string().optional().describe("团队 id：读这个团队发布的组件"),
      query: z.string().optional().describe("只要名字里有这段文字的"),
    }),
    async handler(ctx, a) {
      if (!a.file === !a.team) throw new Error("file 和 team 给一个");
      const c = await figma(ctx);
      await needFeature(ctx, c, DESIGN, "读组件库");
      let components: FigmaComponentMeta[] = [];
      let sets: FigmaComponentSetMeta[] = [];
      let more = false;
      try {
        if (a.file) {
          const key = encodeURIComponent(fileKey(a.file));
          components = (await figmaJson<{ meta: { components: FigmaComponentMeta[] } }>(c, `/v1/files/${key}/components`)).meta?.components ?? [];
          sets = (await figmaJson<{ meta: { component_sets: FigmaComponentSetMeta[] } }>(c, `/v1/files/${key}/component_sets`)).meta?.component_sets ?? [];
        } else {
          const team = encodeURIComponent(a.team!.trim());
          const pages = async <T>(path: string, field: string) => {
            const all: T[] = [];
            let after: number | string | undefined;
            for (let i = 0; i < 5; i++) {
              const r = await figmaJson<{ meta: Record<string, unknown> & { cursor?: { after?: number | string } } }>(c, `${path}?page_size=200${after !== undefined ? `&after=${after}` : ""}`);
              all.push(...((r.meta?.[field] as T[]) ?? []));
              after = r.meta?.cursor?.after;
              if (after === undefined || after === null) return all;
            }
            more = true;
            return all;
          };
          components = await pages<FigmaComponentMeta>(`/v1/teams/${team}/components`, "components");
          sets = await pages<FigmaComponentSetMeta>(`/v1/teams/${team}/component_sets`, "component_sets");
        }
      } catch (e) {
        return refused(ctx, e, "读组件库", "library", "读组件库");
      }
      let list = componentCatalog(components, sets);
      if (a.query) list = list.filter((e) => e.name.toLowerCase().includes(a.query!.toLowerCase()));
      const shown = list.slice(0, 300);
      return [
        `${a.file ? fileKey(a.file) : `团队 ${a.team}`} 发布的组件：组件集 ${list.filter((e) => e.kind === "set").length} 个，单独的组件 ${list.filter((e) => e.kind === "component").length} 个${list.length > shown.length ? `（列出前 ${shown.length} 个，用 query 缩小）` : ""}${more ? "；团队库太大，只读了前几页" : ""}`,
        JSON.stringify(shown),
      ].join("\n");
    },
  });
}

/** Tokens from the published styles and the nodes they live on (the plan without the variables API). */
async function fromStyles(ctx: PluginContext, c: PluginConnection, key: string) {
  let styles: FigmaStyle[];
  try {
    styles = (await figmaJson<{ meta: { styles: FigmaStyle[] } }>(c, `/v1/files/${encodeURIComponent(key)}/styles`)).meta?.styles ?? [];
  } catch (e) {
    const said = await refused(ctx, e, "读样式", "library", "读组件库");
    return { tokens: { version: 1 as const, color: {}, space: [], radius: [], font: { size: [], weight: [] } }, notes: [said] };
  }
  const usable = styles.filter((s) => s.style_type !== "GRID").slice(0, 500);
  // Style entries describe where their values live, but reading those nodes still needs design access.
  if (usable.length && !c.features?.includes(DESIGN.id)) {
    const r = stylesToTokens([], {});
    r.notes.push("已读样式列表；没有开启“读设计稿”，未读取样式节点的值");
    return r;
  }
  const nodes = usable.length ? await readNodes(c, key, [...new Set(usable.map((s) => s.node_id))], 1) : { nodes: {} as NodesAnswer["nodes"] };
  const docs = Object.fromEntries(Object.entries(nodes.nodes).map(([id, n]) => [id, n?.document]));
  const r = stylesToTokens(usable, docs);
  if (styles.length > usable.length + styles.filter((s) => s.style_type === "GRID").length) r.notes.push("样式超过 500 个，只读了前 500 个");
  return r;
}

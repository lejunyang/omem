/**
 * A Figma node as a baseline (docs/v2/loops/ui-design.md §8.4): the host reads one node with the caller's
 * Figma connection (their own, or one shared with them) and turns it into the same tree a page is read
 * into, with the built-in Figma plugin's own pure functions (plugins/figma/probe.ts). Used when
 * `uidesign_check` is given `baseline: "figma:<file>:<node>"`; the plugin's `figma_node` keeps the
 * same tree as a probe with `save: true` (PluginContext.saveProbe).
 *
 * A Figma component is named as Figma names it (the component set's name); a page names it as the
 * spec does. `specNames` renames the Figma side by the spec's `figma.names`, so the two meet.
 */
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { figmaJson, fileKey, nodeId, nodeLink, PROVIDER } from "../../../plugins/figma/api.ts";
import { figmaToProbe, type FigmaLibrary, type FigmaNode } from "../../../plugins/figma/probe.ts";
import type { Probe, ProbeNode, Spec } from "./types.ts";

const DEPTH = 6;

type NodesAnswer = { name: string; lastModified: string; nodes: Record<string, (FigmaLibrary & { document: FigmaNode }) | null> };

/** `figma:<file key or link>:<node id>` (the node id may itself hold `:`), or a Figma link with `node-id`. */
export function parseFigmaRef(ref: string): { file: string; node: string } | null {
  const s = ref.trim();
  if (/^https:\/\/(www\.)?figma\.com\//.test(s)) {
    const m = /[?&]node-id=([^&#]+)/.exec(s);
    return m ? { file: fileKey(s), node: nodeId(s) } : null;
  }
  const m = /^figma:([^:]+):(.+)$/.exec(s);
  if (!m) return null;
  return { file: fileKey(m[1]), node: nodeId(m[2]) };
}

/** Read one node as a probe (source `figma`), as `userId` with their Figma connection. */
export async function readFigmaProbe(app: App, userId: string, file: string, node: string, depth = DEPTH): Promise<Probe> {
  const { pluginConnectionFor } = await import("../../kernel/identity/connections/connection-sharing.ts");
  const c = await pluginConnectionFor(app, userId, PROVIDER);
  if (!c) throw new HttpError(400, "还没有连接 Figma（也没有人把连接共享给你）：在账号页连接 Figma 后再用 Figma 节点作基准");
  if (c.features && !c.features.includes("design")) throw new HttpError(403, "Figma 的连接没有打开“读设计稿”：在账号页给 Figma 打开它，再用 Figma 节点作基准");
  const key = fileKey(file);
  if (!/^I?\d+:\d+(;I?\d+:\d+)*$/.test(node)) throw new HttpError(400, `Figma 节点 id 不对：${node}（写成 1:2，或链接里的 node-id=1-2）`);
  let r: NodesAnswer;
  try {
    r = await figmaJson<NodesAnswer>(c, `/v1/files/${encodeURIComponent(key)}/nodes?ids=${encodeURIComponent(node)}&depth=${depth}`);
  } catch (e) {
    const status = (e as { status?: number }).status;
    throw new HttpError(status === 403 || status === 404 ? status : 502, `读 Figma 节点失败：${(e as Error).message}`);
  }
  const n = r.nodes?.[node];
  if (!n?.document) throw new HttpError(404, `Figma 文件 ${key} 里没有节点 ${node}（id 不对，或已经删了）`);
  const root = figmaToProbe(n.document, { depth, library: { components: n.components, componentSets: n.componentSets } });
  return { source: "figma", url: nodeLink(key, node), viewport: [root.box[2], root.box[3]], dpr: 1, at: r.lastModified || new Date().toISOString(), root };
}

/**
 * The Figma tree with its components named as the spec names them: a Figma name listed in an entry's
 * `figma.names` (or equal to the entry's name, case aside) becomes the entry's `name`. A new tree; the
 * given one is not changed.
 */
export function specNames(probe: Probe, spec: Spec | null): Probe {
  if (!spec?.components.length) return probe;
  const names = new Map<string, string>();
  for (const e of spec.components) {
    names.set(e.name.toLowerCase(), e.name);
    for (const n of e.figma?.names ?? []) names.set(n.toLowerCase(), e.name);
  }
  const walk = (node: ProbeNode): ProbeNode => {
    const comp = node.comp ? { ...node.comp, name: names.get(node.comp.name.toLowerCase()) ?? node.comp.name } : undefined;
    return { ...node, ...(comp ? { comp } : {}), children: node.children.map(walk) };
  };
  return { ...probe, root: walk(probe.root) };
}

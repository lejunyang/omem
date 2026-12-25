import type { PluginConnection, PluginContext } from "../../src/kernel/modules/plugins/types.ts";

/** Shared by the Figma tools: the caller's connection, calls with readable errors, ids from links. */
export const PROVIDER = "connect-figma";

export class FigmaError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function figmaJson<T>(c: PluginConnection, path: string, init?: RequestInit): Promise<T> {
  const r = await c.fetch(path, { ...init, headers: { accept: "application/json", ...(init?.body ? { "content-type": "application/json" } : {}), ...(init?.headers as Record<string, string> | undefined) } });
  const t = await r.text();
  if (!r.ok) {
    let said = t.slice(0, 300);
    try {
      const j = JSON.parse(t) as { err?: string; message?: string };
      said = j.message ?? j.err ?? said;
    } catch {}
    throw new FigmaError(`Figma ${path.split("?")[0]}：HTTP ${r.status} ${said}`, r.status);
  }
  return (t ? JSON.parse(t) : {}) as T;
}

/** The caller's Figma connection; without one the tool says how to get one. */
export async function figma(ctx: PluginContext): Promise<PluginConnection> {
  const c = await ctx.connection(PROVIDER);
  if (!c) throw new Error("还没有连接 Figma：请在 omem 的账号页连接 Figma 后再试");
  return c;
}

/**
 * A file key from a key or a link (figma.com/file/<key>/…, /design/<key>/…); a branch's link
 * (…/design/<key>/branch/<branch key>/…) names the branch, whose key is what the API reads.
 */
export function fileKey(id: string): string {
  const branch = /figma\.com\/(?:file|design|board|proto)\/[\w-]+\/branch\/([\w-]+)/.exec(id)?.[1];
  return branch ?? /figma\.com\/(?:file|design|board|proto)\/([\w-]+)/.exec(id)?.[1] ?? id.trim();
}

/** A node id from an id (`1:2`, or `1-2` as links write it) or a link with `node-id=`. */
export function nodeId(id: string): string {
  const s = id.trim();
  const fromLink = /[?&]node-id=([^&#]+)/.exec(s)?.[1];
  const raw = fromLink ? decodeURIComponent(fromLink) : s;
  // Instance children are `I1:2;3:4`; links write `:` as `-`.
  return raw.split(";").map((p) => (/^I?\d+-\d+$/.test(p) ? p.replace("-", ":") : p)).join(";");
}

/** Node ids from `nodes`, or from the file link when it names one. */
export function nodeIds(file: string, nodes: string | string[] | undefined, max: number): string[] {
  const list = (Array.isArray(nodes) ? nodes : nodes ? nodes.split(/[,\s]+/) : []).filter(Boolean).map(nodeId);
  if (!list.length && /[?&]node-id=/.test(file)) list.push(nodeId(file));
  const unique = [...new Set(list)];
  if (!unique.length) throw new Error("要给节点：nodes 写节点 id（1:2）或带 node-id 的链接；file 是带 node-id 的链接时可以不写");
  if (unique.length > max) throw new Error(`一次最多 ${max} 个节点，这次给了 ${unique.length} 个`);
  for (const id of unique) if (!/^I?\d+:\d+(;I?\d+:\d+)*$/.test(id)) throw new Error(`节点 id 不对：${id}（写成 1:2，或链接里的 node-id=1-2）`);
  return unique;
}

export const nodeLink = (key: string, id: string) => `https://www.figma.com/design/${key}?node-id=${encodeURIComponent(id.replace(/:/g, "-"))}`;

/**
 * A call refused for missing access: with a feature to turn on, the person is told with a link that
 * asks for it (and the conversation goes on once they authorize); otherwise the plain reason.
 */
export async function refused(ctx: PluginContext, e: unknown, what: string, feature: string, label: string): Promise<string | never> {
  const status = (e as { status?: number }).status;
  if (status !== 403) throw e;
  const reason = `${what}被 Figma 拒绝（403）：要在账号页给 Figma 打开“${label}”，或这个文件你没有权限`;
  if (ctx.needAccess) return await ctx.needAccess({ provider: PROVIDER, features: [feature], reason });
  throw new Error(`${reason}。${(e as Error).message}`);
}

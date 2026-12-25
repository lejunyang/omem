import { grantedFeatures } from "../../src/kernel/identity/features.ts";
import type { PluginApi, PluginConnection, PluginContext } from "../../src/kernel/modules/plugins/types.ts";
import { figma, figmaJson, fileKey, nodeId, nodeLink, PROVIDER } from "./api.ts";

/**
 * Writing to Figma (docs/v2/loops/ui-design.md §9.2, group `figma-write`): a comment on a node or a reply,
 * and a link put on a node as a dev resource. With the caller's own connection, without asking the
 * owner first; the host writes every call to audit_events and the run (src/kernel/modules/plugins/catalog/objects.ts).
 * Variables are not written.
 */
export const WRITE_FEATURES = [
  { id: "comments-write", label: "写评论", description: "助手以你的身份在 Figma 节点上发评论、回复评论（你让它发的时候）", scopes: ["file_comments:write"] },
  { id: "dev-write", label: "写开发资源", description: "助手把原型、分支或文档的链接挂到 Figma 节点上（开发模式里能看到）", scopes: ["file_dev_resources:write"] },
];

/** Request OAuth only for missing grants; a local switch needs to be turned back on in omem. */
export async function needFeature(ctx: PluginContext, c: PluginConnection, feature: { id: string; label: string }, what: string) {
  if (c.features?.includes(feature.id)) return;
  const account = c.shared ? "连接主人的账号页" : "账号页";
  if (c.features && grantedFeatures(PROVIDER, c.scopes).includes(feature.id))
    throw new Error(`Figma 的“${feature.label}”在${account}被关掉了，打开后再试`);
  const reason = `${what}要 Figma 的“${feature.label}”权限，现在的连接未授权：请在${account}给 Figma 打开“${feature.label}”`;
  throw new Error(!c.shared && ctx.needAccess ? await ctx.needAccess({ provider: PROVIDER, features: [feature.id], reason }) : reason);
}

/** Figma said no: name the feature to turn on, or the file the person cannot comment on. */
async function writeRefused(ctx: PluginContext, e: unknown, feature: (typeof WRITE_FEATURES)[number], what: string): Promise<never> {
  if ((e as { status?: number }).status === 403) {
    const reason = `${what}被 Figma 拒绝（403）：要在账号页给 Figma 打开“${feature.label}”，或你在这个文件里没有${feature.id === "dev-write" ? "编辑" : "评论"}权限`;
    throw new Error(ctx.needAccess ? await ctx.needAccess({ provider: PROVIDER, features: [feature.id], reason }) : `${reason}。${(e as Error).message}`);
  }
  throw e;
}

export function registerWriteTools(api: PluginApi) {
  const z = api.z;
  api.tool({
    name: "figma_comment",
    group: "figma-write",
    whenConnected: true,
    write: true,
    description:
      "以你的 Figma 连接在文件里发评论：给 node 就钉在那个节点上，给 reply_to（评论 id）就是回复那条评论（只能回复顶层评论），都不给是对整个文件的评论。" +
      "直接发出、不经本人批准，每次记审计；只在本人或提问的人要你发的时候用。要在账号页给 Figma 打开“写评论”。",
    schema: z.object({
      file: z.string().min(1).describe("文件 key 或文件链接；链接带 node-id 时就钉在那个节点上"),
      node: z.string().optional().describe("节点 id（1:2）或带 node-id 的链接"),
      message: z.string().trim().min(1).max(5000).describe("评论正文"),
      reply_to: z.string().optional().describe("回复的评论 id"),
    }),
    async handler(ctx, a) {
      const c = await figma(ctx);
      const feature = WRITE_FEATURES[0];
      await needFeature(ctx, c, feature, "发评论");
      const key = fileKey(a.file);
      const node = a.node ? nodeId(a.node) : /[?&]node-id=/.test(a.file) ? nodeId(a.file) : undefined;
      if (node && !/^I?\d+:\d+(;I?\d+:\d+)*$/.test(node)) throw new Error(`节点 id 不对：${node}（写成 1:2，或链接里的 node-id=1-2）`);
      // A connection shared with the caller posts as its owner: the comment says who asked for it.
      const message = c.shared ? `${a.message}\n\n（由${c.shared.forName}经 omem 发出）` : a.message;
      const body = a.reply_to ? { message, comment_id: a.reply_to.trim() } : node ? { message, client_meta: { node_id: node, node_offset: { x: 0, y: 0 } } } : { message };
      let r: { id?: string };
      try {
        r = await figmaJson<{ id?: string }>(c, `/v1/files/${encodeURIComponent(key)}/comments`, { method: "POST", body: JSON.stringify(body) });
      } catch (e) {
        return await writeRefused(ctx, e, feature, "发评论");
      }
      const where = a.reply_to ? `回复了评论 ${a.reply_to}` : node ? `在节点 ${node} 上发了评论` : "对文件发了评论";
      return `已${where}（评论 ${r.id ?? "?"}，以 ${c.account} 的身份${c.shared ? `，用 ${c.shared.ownerName} 共享的连接，正文末尾注明了是你让发的` : ""}）：${node ? nodeLink(key, node) : `https://www.figma.com/design/${key}`}`;
    },
  });

  api.tool({
    name: "figma_dev_resource",
    group: "figma-write",
    whenConnected: true,
    write: true,
    description: "把一个链接（原型预览、代码分支、需求文档）挂到 Figma 节点上，成为它的开发资源：开发模式里选中节点就能看到。直接写、不经本人批准，每次记审计。要在账号页给 Figma 打开“写开发资源”。",
    schema: z.object({
      file: z.string().min(1).describe("文件 key 或文件链接；链接带 node-id 时就挂在那个节点上"),
      node: z.string().optional().describe("节点 id（1:2）或带 node-id 的链接"),
      url: z.string().url().describe("要挂的链接（http 或 https）"),
      name: z.string().trim().min(1).max(200).describe("链接在 Figma 里显示的名字"),
    }),
    async handler(ctx, a) {
      const c = await figma(ctx);
      const feature = WRITE_FEATURES[1];
      await needFeature(ctx, c, feature, "挂开发资源");
      if (!/^https?:\/\//.test(a.url)) throw new Error("url 要是 http 或 https 链接");
      const key = fileKey(a.file);
      const node = a.node ? nodeId(a.node) : /[?&]node-id=/.test(a.file) ? nodeId(a.file) : undefined;
      if (!node || !/^I?\d+:\d+(;I?\d+:\d+)*$/.test(node)) throw new Error("要给节点：node 写节点 id（1:2）或带 node-id 的链接");
      let r: { links_created?: { id: string }[]; errors?: { error: string; node_id?: string }[] };
      try {
        r = await figmaJson(c, "/v1/dev_resources", { method: "POST", body: JSON.stringify({ dev_resources: [{ name: a.name, url: a.url, file_key: key, node_id: node }] }) });
      } catch (e) {
        return await writeRefused(ctx, e, feature, "挂开发资源");
      }
      if (r.errors?.length) throw new Error(`Figma 没挂上：${r.errors.map((x) => x.error).join("；")}`);
      return `已把“${a.name}”挂到节点 ${node} 上（开发资源 ${r.links_created?.[0]?.id ?? "?"}，以 ${c.account} 的身份${c.shared ? `，用 ${c.shared.ownerName} 共享的连接` : ""}）：${nodeLink(key, node)}`;
    },
  });
}

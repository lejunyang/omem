import { z } from "zod";
import type { ToolContext } from "./context.ts";
import { HttpError, truncate, localStamp } from "../../core/util.ts";
import { def, type Tool } from "./registry.ts";
import { isToolOwner } from "../identity/tools.ts";
import { findThread } from "../agent/session/threads.ts";
import { taskInput } from "./turn.ts";
import { space, writeSpace } from "./scope.ts";
import { pluginStore } from "../modules/plugins/store.ts";

// ------------------------------------------------------------------ plugins

/** The host supplies the plugin and spec. The model cannot select either in a call. */
const pluginTurn: NonNullable<Tool["available"]> = async (app, userId, turn) => {
  if (isToolOwner(userId)) return true;
  if (!turn?.runId || !turn.spec || !turn.plugin || app.config.plugins.disabled.includes(turn.plugin)) return false;
  const { findPlugin } = await import("../modules/plugins/registry.ts");
  const p = findPlugin(turn.plugin);
  const spec = p?.specs.find(s => s.name === turn.spec && s.plugin === turn.plugin);
  if (!p?.enabled || !spec || spec.status !== "active" || (p.source === "data" &&
      (p.trust !== "trusted" || !p.tools.some(t => t.members && spec.tools.includes(t.name))))) return false;
  const input = await taskInput(app, userId, turn.runId, ["ask", "agent"]);
  if (!input) return false;
  if (typeof input.conversationId !== "string") return input.spec === turn.spec;
  const thread = await findThread(app, input.conversationId);
  return thread?.userId === userId && thread.settings.spec === turn.spec;
};

async function turnStore(ctx: ToolContext, write = false) {
  if (!ctx.plugin || ctx.actor !== "agent") throw new HttpError(400, "这个工具只在插件的 Agent 运行里可用");
  const spaceId = write ? await writeSpace(ctx, ctx.spaceId) : await space(ctx, ctx.spaceId);
  return pluginStore(ctx.app, ctx.plugin, ctx.userId, spaceId, "current");
}

export function registerPluginTools() {
  def({
    name: "plugin_query", available: pluginTurn,
    readsOwnerData: true,
    description: "读本插件存的记录（docs/v2/plugins.md）：给 key 取一条，不给则按创建时间从新到旧列出集合里的记录。只能读本次运行所属插件、本人的数据。",
    schema: z.object({
      collection: z.string().describe("集合名，如 attempts"),
      key: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional().describe("默认 50"),
      since: z.string().optional().describe("只要这个时间（ISO）以后创建的"),
    }),
    handler: async (ctx, a) => {
      const store = await turnStore(ctx);
      if (a.key) {
        const data = await store.get(a.collection, a.key);
        return data ? JSON.stringify(data, null, 1) : `${a.collection} 里没有 ${a.key}`;
      }
      const rows = await store.list(a.collection, { limit: a.limit ?? 50, since: a.since });
      if (!rows.length) return `${a.collection} 里还没有记录`;
      return truncate(rows.map((r) => `- ${r.key}（${localStamp(r.createdAt, ctx.app.config.timezone)}）：${JSON.stringify(r.data)}`).join("\n"), 30_000);
    },
  });

  def({
    name: "plugin_put", readsOwnerData: true, available: pluginTurn,
    description: "写本插件的一条记录：给 key 就覆盖那一条，不给就新加一条。只写插件自己的工作数据（进度、草稿、设置）；偏好和经验用 remember。",
    schema: z.object({ collection: z.string(), key: z.string().optional(), data: z.record(z.string(), z.unknown()) }),
    write: true,
    handler: async (ctx, a) => {
      const key = await (await turnStore(ctx, true)).put(a.collection, a.key, a.data);
      return `已写入 ${a.collection}/${key}`;
    },
  });
}

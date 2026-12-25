import type { ToolContext } from "../../../kernel/tools/context.ts";
import { requireItem } from "../access.ts";
import { scopeFor } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { inScope } from "../../../kernel/tools/scope.ts";

export async function flowItem(ctx: ToolContext, id: string, mode: "read" | "write" | "flow") {
  const write = mode !== "read";
  const item = await requireItem(ctx.app, id, ctx.userId, mode);
  const readable = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
  const allowed = await scopeFor(ctx.app, ctx.userId, write ? ctx.writable ?? ctx.spaces : ctx.spaces);
  if (item.userId !== ctx.userId || readable && !readable.includes(item.spaceId) || allowed && !allowed.includes(item.spaceId)) throw new HttpError(403, "不能访问或修改该事项的流程");
  if (write) await inScope(ctx, item.spaceId, "事项", mode === "flow" ? "flows.operate" : "items.edit");
  return item;
}

export function flowActor(ctx: ToolContext) { return { actor: ctx.actor === "user" ? "owner" : ctx.spec ?? ctx.role ?? "assistant", userId: ctx.userId, runId: ctx.runId ?? undefined }; }

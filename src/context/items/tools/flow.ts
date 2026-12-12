import type { ToolContext } from "../../../kernel/tools/context.ts";
import { requireItem } from "../../../items/access.ts";
import { OWNER, scopeFor } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { inScope } from "../../../kernel/tools/scope.ts";

export function flowItem(ctx: ToolContext, id: string, mode: "read" | "write" | "flow") {
  const write = mode !== "read";
  const item = requireItem(ctx.app, id, ctx.userId ?? OWNER, mode);
  const readable = scopeFor(ctx.app, ctx.userId ?? OWNER, ctx.spaces);
  const allowed = scopeFor(ctx.app, ctx.userId ?? OWNER, write ? ctx.writable ?? ctx.spaces : ctx.spaces);
  if (item.userId !== (ctx.userId ?? OWNER) || readable && !readable.includes(item.spaceId) || allowed && !allowed.includes(item.spaceId)) throw new HttpError(403, "不能访问或修改该事项的流程");
  if (write) inScope(ctx, item.spaceId, "事项", mode === "flow" ? "flows.operate" : "items.edit");
  return item;
}

export function flowActor(ctx: ToolContext) { return { actor: ctx.actor === "user" ? "owner" : ctx.spec ?? ctx.role ?? "assistant", userId: ctx.userId ?? OWNER, runId: ctx.runId ?? undefined }; }

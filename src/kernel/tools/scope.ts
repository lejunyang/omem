// Which spaces a tool call may read and write (docs/v2/restructure.md §4): shared by every module's tools.
import { can } from "../identity/permissions.ts";
import type { Capability } from "../identity/capabilities.ts";
import { one } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { OWNER, canWrite } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { overlayRepo } from "../../loops/coding/branch/worktree-index.ts";
import type { ToolContext } from "./context.ts";

export function space(ctx: ToolContext, requested?: string | null) {
  const id = requested || ctx.spaceId;
  if (!findSpace(ctx.app, id)) throw new HttpError(400, `没有空间 ${id}；用 list_spaces 查看`);
  if (!canRead(ctx, id)) throw new HttpError(403, `本次任务不能访问空间 ${id}`);
  return id;
}

/** In this run's read scope; a branch or delegation index goes with the repository it is over. */
export function canRead(ctx: ToolContext, id: string) {
  if (!ctx.spaces || ctx.spaces.includes(id)) return true;
  if (ctx.sourceSpaces) return false;
  const repo = overlayRepo(ctx.app, id);
  return !!repo && ctx.spaces.includes(repo);
}

/** Reject objects that live outside the spaces this caller may write. */
export function inScope(ctx: ToolContext, spaceId: string, what: string, permission: Capability | "wiki.write" | "memory.write" = "memory.write") {
  if (!can(ctx.app, ctx.userId ?? OWNER, permission, spaceId)) throw new HttpError(403, `无权修改空间 ${spaceId}`);
  const w = ctx.writable ?? ctx.spaces;
  if (w && !w.includes(spaceId))
    throw new HttpError(403, ctx.spaces && ctx.spaces.includes(spaceId) ? `空间 ${spaceId} 这次只能读，不能修改其中的${what}；写进当前空间 ${ctx.spaceId}` : `本次任务不能修改空间 ${spaceId} 中的${what}`);
}

/** A space to write into: readable and writable. */
export function writeSpace(ctx: ToolContext, requested?: string | null, permission: Capability | "wiki.write" | "memory.write" = "memory.write") {
  const id = space(ctx, requested);
  if (findSpace(ctx.app, id)!.kind === "worktree") throw new HttpError(403, `空间 ${id} 是交办工作区的临时索引，只能读；写进对应的仓库或项目空间`);
  inScope(ctx, id, "内容", permission);
  return id;
}

/**
 * A repository to delegate coding into: one this run may write, or a repository under a project
 * space it may write (a stage of an item in the project hands coding to that project's repos).
 */
export function codeSpace(ctx: ToolContext, requested: string) {
  const id = space(ctx, requested);
  const s = findSpace(ctx.app, id)!;
  const w = ctx.writable ?? ctx.spaces;
  if (s.kind === "repo" && s.parentId && w && !w.includes(id) && w.includes(s.parentId) && canWrite(ctx.app, ctx.userId ?? OWNER, id)) {
    inScope(ctx, s.parentId, "内容");
    return id;
  }
  return writeSpace(ctx, requested);
}

/** The thread a run belongs to (card callbacks come back there). */
export function runThread(ctx: ToolContext) {
  if (!ctx.runId) return null;
  const r = one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId);
  const input = r ? (JSON.parse(r.input) as { conversationId?: string; threadId?: string }) : {};
  return input.conversationId ?? input.threadId ?? null;
}

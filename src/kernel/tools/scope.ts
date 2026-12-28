// Which spaces a tool call may read and write (docs/v2/restructure.md §4): shared by every module's tools.
import { can, isOwner, requirePerm } from "../identity/permissions.ts";
import type { Capability } from "../identity/capabilities.ts";
import { one } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { canWrite, personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { overlayRepo } from "../../loops/coding/branch/worktree-index.ts";
import { runUser } from "../identity/run-subjects.ts";
import type { ToolContext } from "./context.ts";

export async function space(ctx: ToolContext, requested?: string | null) {
  const id = requested || ctx.spaceId;
  if (!await findSpace(ctx.app, id)) throw new HttpError(400, `没有空间 ${id}；用 list_spaces 查看`);
  if (!await canRead(ctx, id)) throw new HttpError(403, `本次任务不能访问空间 ${id}`);
  return id;
}

/** In this run's read scope; a branch or delegation index goes with the repository it is over. */
export async function canRead(ctx: ToolContext, id: string) {
  if (!ctx.spaces || ctx.spaces.includes(id)) return true;
  if (ctx.sourceSpaces) return false;
  const repo = await overlayRepo(ctx.app, id);
  return !!repo && ctx.spaces.includes(repo);
}

/** A member refused in a space he only reads: what is about himself still goes in his own space. */
type WritePermission = Capability | "wiki.write" | "memory.write" | "space.manage";

async function ownSpaceHint(ctx: ToolContext, spaceId: string, permission: WritePermission) {
  if (permission === "space.manage") return "";
  const own = ctx.userId && !await isOwner(ctx.app, ctx.userId) ? personalSpaceId(ctx.userId) : null;
  if (!own || own === spaceId || !await can(ctx.app, ctx.userId, permission, own) || (ctx.writable ?? ctx.spaces)?.includes(own) === false) return "";
  return `（这里只能读）。只和这位成员自己有关的偏好、约定、决定写进 ta 的个人空间 ${own}；团队的经验写不进就在回答里说明，不要改写进个人空间`;
}

/** Reject objects that live outside the spaces this caller may write. */
export async function inScope(ctx: ToolContext, spaceId: string, what: string, permission: WritePermission = "memory.write") {
  if (!await can(ctx.app, ctx.userId, permission, spaceId)) throw new HttpError(403, `无权修改空间 ${spaceId}${await ownSpaceHint(ctx, spaceId, permission)}`);
  const w = ctx.writable ?? ctx.spaces;
  if (w && !w.includes(spaceId))
    throw new HttpError(403, ctx.spaces && ctx.spaces.includes(spaceId) ? `空间 ${spaceId} 这次只能读，不能修改其中的${what}；写进当前空间 ${ctx.spaceId}` : `本次任务不能修改空间 ${spaceId} 中的${what}`);
}

/** A space to write into: readable and writable. */
export async function writeSpace(ctx: ToolContext, requested?: string | null, permission: WritePermission = "memory.write") {
  const id = await space(ctx, requested);
  if ((await findSpace(ctx.app, id))!.kind === "worktree") throw new HttpError(403, `空间 ${id} 是交办工作区的临时索引，只能读；写进对应的仓库或项目空间`);
  await inScope(ctx, id, "内容", permission);
  return id;
}

/**
 * A repository to delegate coding into: one this run may write, or a repository under a project
 * space it may write (a stage of an item in the project hands coding to that project's repos).
 */
export async function codeSpace(ctx: ToolContext, requested: string) {
  const id = await space(ctx, requested);
  const s = (await findSpace(ctx.app, id))!;
  const w = ctx.writable ?? ctx.spaces;
  if (s.kind === "repo" && s.parentId && w && !w.includes(id) && w.includes(s.parentId) && await canWrite(ctx.app, ctx.userId, id)) {
    await inScope(ctx, s.parentId, "内容");
    return id;
  }
  return writeSpace(ctx, requested);
}

/** A repository to start or steer coding in: `code.delegate` there, asked first so a refusal names what is missing where. */
export async function delegateSpace(ctx: ToolContext, requested: string) {
  await requirePerm(ctx.app, ctx.userId, "code.delegate", await space(ctx, requested));
  return codeSpace(ctx, requested);
}

/** The spaces of a delegation being steered: the one it belongs to, and every repository it changes. Someone else's takes the global permission. */
export async function delegatedRun(ctx: ToolContext, run: { id: string; spaceId: string | null; input: Record<string, unknown> }) {
  if (!await can(ctx.app, ctx.userId, "code.delegate") && await runUser(ctx.app, run.id) !== ctx.userId) throw new HttpError(403, "只能调整自己发起的编码交办");
  const repos = (run.input.repos as string[] | undefined) ?? [run.spaceId!];
  for (const id of repos) await delegateSpace(ctx, id);
  if (!repos.includes(run.spaceId!)) await codeSpace(ctx, run.spaceId!);
}

/** The thread a run belongs to (card callbacks come back there). */
export async function runThread(ctx: ToolContext) {
  if (!ctx.runId) return null;
  const r = await one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId);
  const input = r ? (JSON.parse(r.input) as { conversationId?: string; threadId?: string }) : {};
  return input.conversationId ?? input.threadId ?? null;
}

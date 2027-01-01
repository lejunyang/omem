import { seqSome } from "../../core/seq.ts";
import type { ToolContext } from "./context.ts";
import { findAgentSpec } from "../agent/prompt/specs.ts";
import { isBuiltinRole } from "../agent/prompt/builtin-roles.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER, personalSpaceId } from "../../core/users.ts";
import { writeSpace, space, runThread } from "./scope.ts";
import { relatedIds, findSpace, knowledgeFamily } from "../../core/spaces.ts";
import { one } from "../../core/db.ts";
import { can } from "../identity/permissions.ts";
import { readersFor, runUser } from "../identity/run-subjects.ts";
import type { Tool } from "./registry.ts";
import { getRun } from "../agent/runs/read.ts";
import { conversationUserMessages } from "../identity/context-ownership.ts";
import { checkOwnersChats } from "./channel-points.ts";

/**
 * The profile a run learns as: its agent spec, or its built-in role (the reviewer, the coder…).
 * The main assistant has none: what it learns is shared, and it teaches profiles by name.
 */
export function ownProfile(ctx: ToolContext): string | null {
  return ctx.spec ?? (ctx.role && ctx.role !== "assistant" ? ctx.role : null);
}

/** Whose own memories the run may look up besides the shared ones: its profile's, and every check's in a review session that covers several. */
export function ownProfiles(ctx: ToolContext): string[] {
  const own = ownProfile(ctx);
  return ctx.checks ?? (own ? [own] : []);
}

/** A profile memories and skills can belong to: an agent spec or a built-in role. */
export function checkProfile(ctx: ToolContext, name: string) {
  if (findAgentSpec(ctx.app, name) || isBuiltinRole(name)) return name;
  throw new HttpError(404, `没有 Agent 档案或内置角色 ${name}；先 list_agents 确认名字，或让本人先创建`);
}

/**
 * The member this run reads for, when their groups' chats and documents filed elsewhere count too
 * (auth/chat-readers.ts): a member's own run over their usual spaces, not the owner, a guest or a replay.
 */
export function readerOf(ctx: ToolContext) {
  const user = ctx.userId;
  if (!user || user === OWNER || ctx.view || ctx.role === "guest" || readersFor(ctx).length > 1) return null;
  return !ctx.spaces || ctx.spaces.includes(personalSpaceId(user)) ? user : null;
}

/** A space to write Wiki pages in: writable, and its person may write the Wiki there (src/kernel/identity/permissions.ts wiki.write). */
export async function wikiSpace(ctx: ToolContext, requested?: string | null) {
  return writeSpace(ctx, requested, "wiki.write");
}

/** The current space and the related ones this caller may read. */
/** 即使工具能写入其他空间，也只按本轮实际授权的材料范围校验证据。 */
export function materialReadScope(ctx: ToolContext) {
  return ctx.sourceSpaces ? ctx.sourceSpaces.filter(space => !ctx.spaces || ctx.spaces.includes(space)) : ctx.spaces;
}

async function homeSpaces(ctx: ToolContext) {
  return [ctx.spaceId, ...await relatedIds(ctx.app, ctx.spaceId)].filter(id => !ctx.spaces || ctx.spaces.includes(id));
}

/** Spaces to read: '*' = all readable, a space id = that one (a business space with its descendants and repositories), nothing = current + related. */
export async function spacesFor(ctx: ToolContext, requested?: string | null, all = false) {
  if (requested === "*" || all) return ctx.spaces ?? undefined;
  if (!requested && await findSpace(ctx.app, ctx.spaceId)) return homeSpaces(ctx);
  const one = await space(ctx, requested);
  return (await knowledgeFamily(ctx.app, one)).filter((id) => id === one || !ctx.spaces || ctx.spaces.includes(id));
}

/** Read the server's recorded task, including assignments inherited from a parent run. */
export async function taskInput(app: ToolContext["app"], userId: string, runId: ToolContext["runId"] | undefined, kinds?: string[]): Promise<Record<string, unknown> | null> {
  if (!runId) return null;
  const row = await one<{ kind: string; input: string }>(app.db, "select kind,input from runs where id=? and status not in ('cancelled','done','failed')", runId);
  return row && (!kinds || kinds.includes(row.kind)) && await runUser(app, runId) === userId ? JSON.parse(row.input) : null;
}

/** Hand-ins belong to the assigned run. Checked both when listing and immediately before dispatch. */
export function taskTool(role: string, kind?: string): NonNullable<Tool["available"]> {
  return async (app, userId, turn) => {
    if (!turn?.runId || turn.role !== role) return false;
    const r = await one<{ kind: string; status: string }>(app.db, "select kind,status from runs where id=?", turn.runId);
    return !!r && (!kind || r.kind === kind) && !["cancelled", "done", "failed"].includes(r.status) && await runUser(app, turn.runId) === userId;
  };
}

/** A candidate, a background job, or a line outside this tool token's write scope has no implicit target. */
export async function turnLine(ctx: ToolContext, permission: "items.edit" | "items.operate") {
  if (!ctx.runId) return undefined;
  const line = await one<{ id: string; title: string; space_id: string; parent_id: string | null }>(ctx.app.db,
    `select i.id,i.title,i.space_id,i.parent_id from runs r join items i on i.id=json_extract(r.output,'$.turnContext.line.id')
      where r.id=? and r.kind='ask' and i.user_id=? and json_extract(r.output,'$.personalTurn')=1
      and json_extract(r.output,'$.turnContext.item.via') in ('explicit','linked')`, ctx.runId, ctx.userId);
  const spaces = ctx.writable ?? ctx.spaces;
  return line && (!spaces || spaces.includes(line.space_id)) && await can(ctx.app, ctx.userId, permission, line.space_id) ? line : undefined;
}

/** The Feishu chat of the conversation this run belongs to, if it is one. */
export async function runLarkChat(ctx: ToolContext) {
  const convId = await runThread(ctx);
  const conv = convId ? await one<{ external_id: string | null }>(ctx.app.db, "select external_id from conversations where id = ? and (channel = 'lark' or channel like 'lark:%')", convId) : undefined;
  // The profile's conversation key is private. A rule continuing it still replies to its trigger chat.
  if (conv?.external_id?.startsWith("guest:")) {
    const { handover, rule } = (await getRun(ctx.app, ctx.runId!)).input as { handover?: { thread: string }; rule: { failureChatId: string } };
    if (handover?.thread === "continue") return rule.failureChatId;
  }
  return conv?.external_id?.split("#")[0] || null;
}

/** This turn answers the owner's own words (not a wake-up, a watched group, a rule or another agent). */
export async function ownerAskedThisTurn(ctx: ToolContext) {
  if (!ctx.runId) return false;
  const r = await one<{ kind: string; input: string }>(ctx.app.db, "select kind, input from runs where id = ?", ctx.runId);
  if (!r || r.kind !== "ask") return false;
  const input = JSON.parse(r.input) as { messageIds?: string[]; userId?: string; coordinate?: unknown; handoff?: unknown };
  if (input.coordinate || input.handoff || (input.userId ?? "owner") !== "owner") return false;
  // Including what the owner added while the turn ran (steer.ts).
  const steered = (await one<{ s: string | null }>(ctx.app.db, "select json_extract(output, '$.steered') s from runs where id = ?", ctx.runId))?.s;
  const ids = [...(input.messageIds ?? []), ...(steered ? (JSON.parse(steered) as string[]) : [])];
  return seqSome(ids, async (id) => !!await one(ctx.app.db, "select 1 from messages where id = ? and role = 'user' and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null and json_extract(meta, '$.wake') is null and json_extract(meta, '$.userId') is null", id));
}

/** Words without spacing and punctuation: a quote copied a little loosely is still the same words. */
const bare = (s: string) => s.replace(/[\s\p{P}\p{S}]/gu, "");
const CONVERSATION_DAYS = 30;
/**
 * Whether the person this run works for wrote `quote` themselves: in the messages this turn answers (and those they
 * added while it ran), or anywhere in this conversation lately. Nobody else's words count, nor what the host or an
 * agent put there (conversationUserMessages).
 */
export async function theirWords(ctx: ToolContext, where: "turn" | "conversation"): Promise<(quote: string) => boolean> {
  const thread = await runThread(ctx), run = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
  if (!thread || !run) return () => false;
  const { messageIds = [] } = run.input as { messageIds?: string[] }, { steered = [] } = run.output as { steered?: string[] };
  const picks = where === "turn" ? [...messageIds, ...steered].map((id) => ({ id }))
    : [{ since: new Date(Date.now() - CONVERSATION_DAYS * 86400_000).toISOString(), before: "9999", limit: 5000 }];
  const said: string[] = [];
  for (const pick of picks) for (const m of await conversationUserMessages(ctx.app, ctx.userId, thread, pick)) said.push(bare(m.text));
  return (quote) => bare(quote).length >= 4 && said.some((text) => text.includes(bare(quote)));
}

/**
 * The person whose items these are asked for this themselves: the owner's own turn, the same for a
 * member in their own conversation, a call they approved, or no run at all (their own tools, the
 * web). Everything else — 整理、巡检、简报、有人找你、规则、唤醒 — acts on its own (items/auto.ts).
 */
export async function ownTurn(ctx: ToolContext) {
  if (ctx.actor === "user" || ctx.approved || !ctx.runId || await ownerAskedThisTurn(ctx)) return true;
  const user = ctx.userId;
  if (user === OWNER) return false;
  const r = await one<{ kind: string; input: string }>(ctx.app.db, "select kind, input from runs where id = ?", ctx.runId);
  if (!r || r.kind !== "ask") return false;
  const input = JSON.parse(r.input) as { messageIds?: string[]; userId?: string; coordinate?: unknown; handoff?: unknown };
  if (input.coordinate || input.handoff || input.userId !== user) return false;
  return seqSome(input.messageIds ?? [], async (id) => !!await one(ctx.app.db, "select 1 from messages where id = ? and role = 'user' and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null and json_extract(meta, '$.wake') is null", id));
}

/**
 * A new item is the owner's own business. Two kinds of runs kept turning other people's into it:
 * the turn answering a colleague who asked the assistant (or the bot in a group) to do something for
 * them — the assistant's job, followed with a work file and a wake, not a to-do of the owner's — and
 * the ingest of a group the owner is not in, which the chat's channel judges (channel-points.ts ownersChats).
 */
export async function notOwnersBusiness(ctx: ToolContext, refs: string[]) {
  const run = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
  if (!run) return;
  const by = run.trigger?.by;
  if (run.kind === "ask" && by && by.key !== "user:owner" && (run.trigger?.via === "chat" || run.trigger?.via === "guest"))
    throw new HttpError(403, `这是${by.name}请助手做的事，不是本人的事项，不要建：要接着跟进就用 omem 的 write_file 工具写工作文件（不是后端自带的改文件工具），用 wake 回来看`);
  if (run.kind !== "ingest" || !refs.length) return;
  await checkOwnersChats(ctx, refs);
}

import { randomBytes } from "node:crypto";
import type { ToolContext } from "./context.ts";
import { closeDesktopExecutor } from "../agent/commands/desktop-executor.ts";
import type { App } from "../../core/app.ts";
import { HttpError, sameSecret } from "../../core/util.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { runUser } from "../identity/run-subjects.ts";

/** ACP and network rules also cover model calls without tools. A shared login pays
 * for the model, but never replaces the person whose run is doing the work. */
export async function modelOnlyContext(app: App, backend: string, runId: string | null, accountUserId?: string): Promise<ToolContext> {
  const userId = runId ? await runUser(app, runId) : accountUserId ?? (await hostAccount(app)).userId;
  return { app, runId, userId, spaceId: "", spaces: [], tools: new Set(), agentProfile: backend, actor: "agent" };
}

// --------------------------------------------------------------- tool tokens

type TokenContext = Omit<ToolContext, "app">;
const tokens = new Map<string, TokenContext>();

export function issueToolToken(ctx: TokenContext) {
  if (!ctx.userId?.trim()) throw new HttpError(400, "签发工具令牌需要明确使用人");
  const token = "ot_" + randomBytes(18).toString("base64url");
  // A context copied from another token's lookup carries that token; this one is its own.
  if ("token" in ctx) { const { token: _old, ...rest } = ctx; ctx = rest; }
  tokens.set(token, { ...ctx });
  return token;
}

/**
 * A live session keeps the token it was opened with. `turn`: the token prepared for the turn now using
 * it: that turn's tool set applies (a handoff turn cannot start rounds, the owner's next message can),
 * not the set of whichever turn happened to open the session.
 */
export function retargetToolToken(token: string, runId: string | null, turn?: string) {
  const ctx = tokens.get(token);
  if (!ctx) return;
  const next = turn && turn !== token ? tokens.get(turn) : undefined;
  if (turn && turn !== token && !next) throw new HttpError(403, "这一轮的工具令牌已失效");
  if (next && (next.userId !== ctx.userId || next.actor !== ctx.actor)) throw new HttpError(403, "不能跨账号复用会话的工具令牌");
  if (ctx.runId !== runId || (turn && turn !== token)) closeDesktopExecutor(token);
  if (next) {
    // Aliases and command turn cleanup refer to this object. Keep the running
    // process's executor, but discard even optional rights absent from the new turn.
    const { commandTurn, commandTurns, commandHomeUser, commandSandbox } = ctx;
    for (const key of Object.keys(ctx)) if (!Object.hasOwn(next, key)) Reflect.deleteProperty(ctx, key);
    Object.assign(ctx, next, { commandTurn, commandTurns, commandHomeUser, commandSandbox });
  }
  ctx.runId = runId;
}

export function trackCommandTurns(token: string) {
  const ctx = tokens.get(token);
  if (ctx) ctx.commandTurns = true;
}

/** A declared command the backend ran itself, outside any of the agent's turns (see `commandTurns`). */
export const outsideCommandTurn = (ctx: ToolContext) => !!ctx.commandTurns && !ctx.commandTurn;

export function beginCommandTurn(token: string) {
  const ctx = tokens.get(token);
  if (!ctx) return;
  const turn = randomBytes(18).toString("base64url");
  ctx.commandTurn = turn;
  return () => { if (ctx.commandTurn === turn) { closeDesktopExecutor(token); delete ctx.commandTurn; } };
}

const tokenCleanups = new Map<string, Set<() => unknown>>();

export function onToolTokenRevoked(token: string, close: () => unknown) {
  const set = tokenCleanups.get(token) ?? new Set();
  tokenCleanups.set(token,set);
  set.add(close);
  return () => { set.delete(close); if (!set.size) tokenCleanups.delete(token); };
}

/** Older tokens that stand for a token of this process (an agent that lived through a restart, agents/hosted.ts). */
const aliases = new Map<string, Set<string>>();

/**
 * Let `alias` (the token an agent process was launched with before omem restarted) act as `token`
 * (the one this process prepared for the same turn): the same context, revoked together.
 */
export function aliasToolToken(alias: string, token: string) {
  const ctx = tokens.get(token);
  if (!ctx || alias === token) return false;
  tokens.set(alias, ctx);
  const set = aliases.get(token) ?? new Set<string>();
  aliases.set(token, set);
  set.add(alias);
  return true;
}

export async function revokeToolToken(token: string) {
  tokens.delete(token);
  for (const close of tokenCleanups.get(token) ?? []) await close();
  const older = aliases.get(token);
  aliases.delete(token);
  for (const alias of older ?? []) await revokeToolToken(alias);
}

/** Tests: a second App in the same process starts without the first one's tokens, as a restarted omem would. */
export function forgetToolTokensForTests() {
  tokens.clear();
  aliases.clear();
}

export async function toolContextForToken(app: App, token: string): Promise<ToolContext | null> {
  const ctx = tokens.get(token);
  if (ctx) return { app, ...ctx, token };
  if (app.internalToken && sameSecret(token, app.internalToken)) return { app, runId: null, ...await hostAccount(app), spaces: null, tools: null, actor: "user" };
  return null;
}

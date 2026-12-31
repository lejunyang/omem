import type { ToolContext } from "../../../kernel/tools/context.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { runThread } from "../../../kernel/tools/scope.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";

/** Only a single person's own turn may consult personal follow-ups, even on a shared item. */
export async function privateItemTurn(ctx: ToolContext) {
  if (ctx.view || ctx.shadow || ctx.role === "guest" || ctx.role === "front-desk" || ctx.boardAccess ||
      ctx.incomingWork || ctx.commandHomeUser === null || readersFor(ctx).length !== 1 || !await ownTurn(ctx)) return false;
  if (!ctx.runId) return true;
  const thread = await runThread(ctx);
  if (!thread) return false;
  const { findThread } = await import("../../../kernel/agent/session/threads.ts");
  const conversation = await findThread(ctx.app, thread);
  return !!conversation && !conversation.settings.group;
}

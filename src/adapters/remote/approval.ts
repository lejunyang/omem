import type { AppEvent } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { answerOf } from "../../kernel/agent/command-gate/requests.ts";
import { stopRequested } from "../../kernel/agent/run/runs.ts";
import { cancelAsk } from "../../kernel/asks/asks.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { onToolTokenRevoked, toolContextForToken } from "../../kernel/tools/tokens.ts";

/** A one-call approval is good only on the same turn, until the original deadline. */
export async function answerForRun(ctx: ToolContext, id: string, deadline: number, expired: string) {
  const { app, runId, token } = ctx;
  const stop = new AbortController();
  const off = token ? onToolTokenRevoked(token, () => stop.abort()) : undefined;
  const ended = (event: AppEvent) => {
    if (event.type === "run" && event.runId === runId && ["done", "failed", "cancelled"].includes(event.status)) stop.abort();
  };
  const live = async () => {
    if (!runId || !await one(app.db, "select 1 from runs where id=? and status='running'", runId)) return false;
    const current = token ? await toolContextForToken(app, token) : ctx;
    return current?.runId === runId && current.userId === ctx.userId && current.commandTurn === ctx.commandTurn &&
      !stop.signal.aborted && !stopRequested(runId) && Date.now() < deadline;
  };
  app.events.on("event", ended);
  try {
    if (await live()) {
      const ask = await answerOf(app, id, Math.max(0, deadline - Date.now()), stop.signal);
      if (ask?.status === "answered" && ask.answeredBy === ask.userId && await live()) return ask;
    }
    await cancelAsk(app, id, expired);
    return null;
  } finally {
    off?.();
    app.events.off("event", ended);
  }
}

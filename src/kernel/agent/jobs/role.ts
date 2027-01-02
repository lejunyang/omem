import type { RoleName } from "../../../core/config.ts";
import { run } from "../../../core/db.ts";
import { ITEM_ROLE, itemRoleTools } from "../../../context/items/item-role.ts";
import { runRole, type RoleRunInput } from "../run/runner.ts";
import { quietReason } from "../../../loops/chat/quiet.ts";
import type { RunContext } from "../run/runs.ts";

export { quietReason };

/**
 * A run with nothing to report says so with stay_quiet (quiet.ts), not in its text: such runs stay
 * out of the run list, and what they wrote is kept in the run, not delivered. `summary` is what it
 * wrote, else the reason it gave.
 */
export async function quietOf(ctx: RunContext, text: string) {
  const reason = await quietReason(ctx.app, ctx.run.id);
  return { quiet: !!reason, summary: text.trim() || reason || "" };
}

/** The Agent process went away (it died starting, or the pipe broke): worth one more try. */
const CONNECTION_LOST = /EPIPE|ECONNRESET|connection closed/i;
/** A failure this soon after starting, before any tool call, did nothing yet. */
const RETRY_WITHIN_MS = 120_000;

export async function agent(ctx: RunContext, role: RoleName, spaceId: string, task: string, spaces?: string[] | null, readSpaces?: string[], denyTools?: string[],
  options?: Pick<RoleRunInput, "addTools" | "profileRole" | "ingestItems" | "profileId" | "model" | "effort" | "stageKey" | "investigationTools" | "noExtraMcp">) {
  let acted = false;
  // The item role's tools depend on the kind of run (items/item-role.ts).
  const item = role === ITEM_ROLE ? itemRoleTools(ctx.run.kind, ctx.run.input) : null;
  const deny = [...(denyTools ?? []), ...(item?.denyTools ?? [])];
  const attempt = () =>
    runRole(ctx.app, {
      role,
      stageKey: `agent/${role}`,
      ...(deny.length ? { denyTools: deny } : {}),
      requiredTools: item?.requiredTools,
      ...(item?.addTools ? { addTools: item.addTools } : {}),
      ...options,
      spaceId,
      spaces,
      alsoRead: readSpaces,
      readScope: readSpaces,
      task,
      runId: ctx.run.id,
      signal: ctx.signal,
      onEvent: (e) => {
        if (e.type === "tool") acted = true;
        ctx.event(e.type, e);
      },
      reuseSession: ["heartbeat", "ingest", "dreamer", "brief", "curator", "tutor", "wiki-writer", "wiki-linter", "memory-reviewer", "note-reviewer", "memory-organizer"].includes(role),
    });
  const started = Date.now();
  let r;
  try {
    r = await attempt();
  } catch (e) {
    const message = (e as Error).message;
    if (ctx.signal.aborted || acted || Date.now() - started > RETRY_WITHIN_MS || !CONNECTION_LOST.test(message)) throw e;
    ctx.event("status", { type: "status", text: `Agent 刚开始就断开了（${message}），重试一次` });
    r = await attempt();
  }
  await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  return r;
}

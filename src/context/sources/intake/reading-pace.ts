import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { HttpError, now } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import type { Source } from "../store.ts";
import { readingOverride, supportsReadingTier } from "./reading-tier.ts";

export const readingPaceSchema = z.object({
  tier: z.enum(["follow", "normal", "digest"]),
  hours: z.number().positive().max(168).default(24),
  reason: z.string().trim().min(1),
  condition: z.string().trim().min(1).optional(),
});
type Pace = z.infer<typeof readingPaceSchema>;

export async function activeReadingPace(app: App, sourceId: string) {
  return await one<{ tier: Pace["tier"]; condition: string | null; reason: string; expiresAt: string; userId: string; runId: string | null }>(app.db,
    `select tier, condition, reason, expires_at as "expiresAt", user_id as "userId", run_id as "runId"
     from source_reading_pace where source_id=? and cancelled_at is null and expires_at>?`, sourceId, now()) ?? null;
}

/** 每份聊天只用最后一次设置。先前的档位和取消记录留在审计里。 */
export async function setReadingPace(app: App, source: Source, userId: string, runId: string | null, pace: Pace | null) {
  requireOpenClass("sources", source, "设置临时精读档位");
  if (source.kind !== "chat" || !supportsReadingTier(source)) throw new HttpError(400, "只能给聊天材料设临时精读档位");
  if (pace && (await readingOverride(app, source))?.tier === "store") throw new HttpError(400, "这份材料只入库，不能设临时精读档位");
  const expiresAt = await withinTx(app.db, async () => {
    if (!pace) {
      await run(app.db, "update source_reading_pace set cancelled_at=? where source_id=? and cancelled_at is null", now(), source.id);
      await audit(app, userId, "reading-pace.clear", source.id, { runId });
      return null;
    }
    const until = new Date(Date.now() + pace.hours * 3600_000).toISOString();
    const values = [userId, runId, pace.tier, pace.condition ?? null, pace.reason, until, source.id];
    const updated = await run(app.db, `update source_reading_pace set user_id=?,run_id=?,tier=?,condition=?,reason=?,expires_at=?,cancelled_at=null
      where source_id=?`, ...values);
    if (!updated.changes) await run(app.db, `insert into source_reading_pace(user_id,run_id,tier,condition,reason,expires_at,source_id)
      values(?,?,?,?,?,?,?)`, ...values);
    await audit(app, userId, "reading-pace.set", source.id, { ...pace, expiresAt: until, runId });
    return until;
  });
  await app.emit({ type: "changed", entity: "source", id: source.id });
  return expiresAt;
}

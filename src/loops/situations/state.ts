import type { App } from "../../core/app.ts";
import { one, run, setKv, withinTx } from "../../core/db.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

const PAUSED = "situations-module:paused";
const ACCEPT_AFTER = "situations-module:accept-after";
type RoundWindow = { startedAt: string; windowUntil: string; quietUntil: string | null };
const seen = new WeakMap<App, { enabled: boolean; cutoff: number }>();

/** The host calls this before opening inputs. No scheduled work is started here. */
export async function syncSituationStartup(app: App, at = Date.now()) {
  const enabled = moduleEnabled("situations");
  let cutoff = Number((await one<{ value: string }>(app.db, "select value from kv where key=?", ACCEPT_AFTER))?.value ?? 0);
  const paused = !!await one(app.db, "select 1 from kv where key=?", PAUSED);
  if (!enabled || paused) await withinTx(app.db, async () => {
    // An escalation's existing steps and marks are history, not authorization to send the next step.
    await run(app.db, "update situation_escalations set status='cancelled' where status='waiting'");
    // These are unrelayed copies. The original item events and changes stay in item history.
    await run(app.db, "delete from situation_feedback");
    if (!enabled) await setKv(app.db, PAUSED, "1");
    else {
      cutoff = Math.max(at, cutoff);
      await setKv(app.db, ACCEPT_AFTER, String(cutoff));
      await run(app.db, "delete from kv where key=?", PAUSED);
    }
  });
  seen.set(app, { enabled, cutoff });
  return cutoff;
}

export async function situationCutoff(app: App) {
  const state = seen.get(app);
  return state && state.enabled === moduleEnabled("situations") ? state.cutoff : await syncSituationStartup(app);
}

export async function situationAccepts(app: App, at: number) {
  return moduleEnabled("situations") && Number.isFinite(at) && at >= await situationCutoff(app);
}

/** Show the old round in history, but don't resume a window that elapsed while the module was paused. */
export async function situationResumable(app: App, round: RoundWindow) {
  const cutoff = await situationCutoff(app);
  return !cutoff || Date.parse(round.startedAt) >= cutoff ||
    (Date.parse(round.windowUntil) > cutoff && (round.quietUntil === null || Date.parse(round.quietUntil) > cutoff));
}

/** Generic recovery knows no business table. This module owns persisted replies along its threads. */
export async function recoveredSituationReplyAllowed(app: App, from: { userId: string; createdAt: number; threadSettings: Readonly<Record<string, unknown>> }) {
  const id = from.threadSettings.situation;
  if (id === undefined) return true;
  if (typeof id !== "string" || !await situationAccepts(app, from.createdAt)) return false;
  const round = await one<RoundWindow>(app.db, "select started_at startedAt,window_until windowUntil,quiet_until quietUntil from situation_instances where id=? and user_id=? and status='active'",
    id, from.userId);
  return !!round && await situationResumable(app, round);
}

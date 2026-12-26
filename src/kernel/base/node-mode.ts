import type { App } from "../../core/app.ts";

/**
 * A backup-only instance (`node.mode: "backup"`, 设置 → 设备 → 这台的用途): a machine kept to hold copies of
 * other devices' data and to lend them its agents, with nothing of its own running.
 *
 * What stays: the HTTP API, the paired devices' connections (mesh cards, the connection kept open for a
 * device to call back, its agents used from there), the backup schedule, runs someone starts by hand
 * (the interactive class), and a study trial the owner's other device sent here to run on this machine
 * (`BACKUP_RUNS`). What stops: every other schedule, the other background and bulk runs (they stay
 * queued), the channels and the minute-by-minute loops started at boot (those only after a restart: main.ts).
 */
export const backupOnly = (app: App) => app.config.node.mode === "backup";

/** A relay has no local work queue, even for interactive requests and backups. */
export const relayOnly = (app: App) => app.config.node.mode === "relay";

/**
 * Background runs a backup-only instance still starts. A trial is the owner's own device asking for
 * this machine (its system, its desktop): nothing of this instance's own. Work from another device's
 * task board (`peer-work`) stays held: taking that on is what a full instance is for.
 */
export const BACKUP_RUNS: ReadonlySet<string> = new Set(["peer-trial"]);

/** Schedules a backup-only instance still runs. */
export const BACKUP_SCHEDULES: ReadonlySet<string> = new Set(["peer-backup"]);

/** Whether this schedule kind is held back by the instance's mode (scheduler.ts: not fired, not made up for). */
export const scheduleHeld = (app: App, kind: string) => relayOnly(app) || (backupOnly(app) && !BACKUP_SCHEDULES.has(kind));

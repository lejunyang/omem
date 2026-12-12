import type { App } from "../../core/app.ts";

/**
 * A backup-only instance (`node.mode: "backup"`, 设置 → 设备 → 这台的用途): a machine kept to hold copies of
 * other devices' data and to lend them its agents, with nothing of its own running.
 *
 * What stays: the HTTP API, the paired devices' connections (mesh cards, the connection kept open for a
 * device to call back, its agents used from there), the backup schedule, and runs someone starts by hand
 * (the interactive class). What stops: every other schedule, background and bulk runs (they stay queued),
 * the channels and the minute-by-minute loops started at boot (those only after a restart: main.ts).
 */
export const backupOnly = (app: App) => app.config.node.mode === "backup";

/** Schedules a backup-only instance still runs. */
export const BACKUP_SCHEDULES: ReadonlySet<string> = new Set(["peer-backup"]);

/** Whether this schedule kind is held back by the instance's mode (scheduler.ts: not fired, not made up for). */
export const scheduleHeld = (app: App, kind: string) => backupOnly(app) && !BACKUP_SCHEDULES.has(kind);

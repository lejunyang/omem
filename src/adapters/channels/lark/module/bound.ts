// Implementations the lark manifest calls synchronously (module/data.ts), filled by bind.ts when the
// module's code loads. Nothing is imported here at run time, so the manifest stays out of import cycles.
import type { App } from "../../../../core/app.ts";
import type { Schedule } from "../../../../kernel/runs/scheduler.ts";

export const bound: {
  /** The runners of the six Feishu schedules, by schedule id. A firing may create its run right away (run-trigger.ts reads that synchronously). */
  schedules?: Record<string, (app: App, s: Schedule) => unknown>;
} = {};

/** Emitted on `app.events` once the main bot's start has succeeded or failed (bind.ts startLark); src/main.ts listens by this name. */
export const LARK_BOT_SETTLED = "lark-bot-settled";

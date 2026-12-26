// Implementations the lark manifest calls synchronously (module/data.ts), filled by bind.ts when the
// module's code loads. Nothing is imported here at run time, so the manifest stays out of import cycles.
import type { App } from "../../../../core/app.ts";
import type { Schedule } from "../../../../kernel/runs/scheduler.ts";

export const bound: {
  /** The runners of the six Feishu schedules, by schedule id. A firing may create its run right away (run-trigger.ts reads that synchronously). */
  schedules?: Record<string, (app: App, s: Schedule) => unknown | Promise<unknown>>;
} = {};

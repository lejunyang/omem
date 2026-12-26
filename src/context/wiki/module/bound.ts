// What the wiki module's manifest is asked synchronously, bound when its code loads (bind.ts, from src/app/module-code.ts).
import type { App } from "../../../core/app.ts";

export const bound: {
  /** The nightly coverage queues its plans right when the schedule fires (coverage.ts). */
  runCoverage?: (app: App, opts: { nightly: true }) => unknown | Promise<unknown>;
} = {};

// Implementations the design module's manifest calls synchronously (hooks.ts), filled by bind.ts when the
// module's code loads. Nothing is imported here at run time, so the manifest stays out of import cycles.
import type { App } from "../../../core/app.ts";

export const bound: {
  /** A space's `uidesign` settings, each part checked when it changes and stored cleaned. */
  spaceSettings?: (next: unknown, prev: unknown) => unknown;
  /** Does the space (or the business space it belongs to) name a design spec? */
  hasSpaceSpec?: (app: App, space: string) => boolean | Promise<boolean>;
  /** Is a prototype being made or looked at still holding this run's workspace? */
  holdsWorkspace?: (app: App, runId: string) => boolean | Promise<boolean>;
} = {};

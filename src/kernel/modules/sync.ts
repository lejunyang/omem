// Process-wide tables (tool groups, capabilities, route rules, pull tables, settings sections) keep
// themselves in step with the enabled modules through this registry. It imports nothing at run time,
// so a table file can register even while the module host (host.ts) is still loading its list: a
// manifest part that reaches such a file through its imports must not break start-up.
import type { ModuleManifest } from "./manifest.ts";

type Syncer = (enabled: readonly ModuleManifest[]) => void;
const syncers: Syncer[] = [];
let enabledNow: (() => readonly ModuleManifest[]) | null = null;

/** Register a table's sync. It runs at once when the host is loaded, so the table is right from its import on; otherwise as soon as the host finishes loading. */
export function onModuleSync(fn: Syncer) {
  syncers.push(fn);
  if (enabledNow) fn(enabledNow());
}

/** The host's call at the end of its own loading: tables that registered meanwhile are put in step now. */
export function hostReady(enabled: () => readonly ModuleManifest[]) {
  enabledNow = enabled;
  for (const fn of syncers) fn(enabled());
}

/** Every table again, for a new enabled set (host.ts syncModules). */
export function runModuleSync(enabled: readonly ModuleManifest[]) {
  for (const fn of syncers) fn(enabled);
}

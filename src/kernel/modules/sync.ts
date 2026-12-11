// Process-wide tables (tool groups, capabilities, route rules, pull tables, settings sections, space
// settings) keep themselves in step with the enabled modules through this registry, and read the module
// list from here. The host (host.ts) pushes the list in. This file imports nothing at run time, and the
// tables do not import the host: whatever a module's manifest imports, loading it cannot come back
// around to a table that is only half loaded.
import type { ModuleManifest } from "./manifest.ts";

type Syncer = (enabled: readonly ModuleManifest[]) => void;
const syncers: Syncer[] = [];
let all: readonly ModuleManifest[] = [];
let enabledNow: (() => readonly ModuleManifest[]) | null = null;

/** Every built-in module the host knows, a module after the ones it requires. Empty until the host has loaded. */
export const modules = (): readonly ModuleManifest[] => all;

/** Register a table's sync. It runs at once when the host has loaded, so the table is right from its import on; otherwise as soon as the host finishes loading. */
export function onModuleSync(fn: Syncer) {
  syncers.push(fn);
  if (enabledNow) fn(enabledNow());
}

/** The host's call at the end of its own loading, and whenever the list is replaced (tests). */
export function hostReady(list: readonly ModuleManifest[], enabled: () => readonly ModuleManifest[]) {
  all = list;
  enabledNow = enabled;
  for (const fn of syncers) fn(enabled());
}

/** The list replaced without syncing the tables (tests swap it, then call syncModules). */
export function setKnownModules(list: readonly ModuleManifest[]) {
  all = list;
}

/** Every table again, for a new enabled set (host.ts syncModules). */
export function runModuleSync(list: readonly ModuleManifest[], enabled: readonly ModuleManifest[]) {
  all = list;
  for (const fn of syncers) fn(enabled);
}

let listener: ((raw: readonly ModuleManifest[]) => void) | null = null;
let announced: readonly ModuleManifest[] | null = null;
/** The module list's call at the end of its own file (src/app/module-list.ts): whichever of the list and the host loads first, the host gets the list once both have. */
export function announceModules(raw: readonly ModuleManifest[]) {
  announced = raw;
  listener?.(raw);
}
/** The host's call: take the list now if it was announced, otherwise when it is. */
export function listenForModules(fn: (raw: readonly ModuleManifest[]) => void) {
  listener = fn;
  if (announced) fn(announced);
}
